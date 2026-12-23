import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import { z } from 'zod';
import { db } from './db.js';
import { assertRequiredSchema } from './schema.js';
const roleSchema = z.enum(['student', 'teacher']);
const sessionTokenSchema = z.object({ sub: z.string().uuid(), role: roleSchema });
const uuidParamSchema = z.string().uuid();
const app = express();
const production = process.env.NODE_ENV === 'production';
const port = Number(process.env.PORT || process.env.API_PORT || 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('PORT must be a valid TCP port number.');
const secret = process.env.JWT_SECRET;
if (!secret || secret.length < 32)
    throw new Error('JWT_SECRET must contain at least 32 characters.');
const mediaRoot = path.resolve(process.env.MEDIA_ROOT || 'media/uploads');
mkdirSync(mediaRoot, { recursive: true });
const upload = multer({
    storage: multer.diskStorage({ destination: mediaRoot, filename: (_request, file, callback) => callback(null, `${randomUUID()}${path.extname(file.originalname).toLowerCase()}`) }),
    limits: { fileSize: 250 * 1024 * 1024 },
    fileFilter: (_request, file, callback) => callback(null, /^(audio|video)\//.test(file.mimetype) || file.mimetype === 'text/vtt')
});
if (production)
    app.set('trust proxy', 1);
app.disable('x-powered-by');
const defaultOrigins = production
    ? process.env.RENDER_EXTERNAL_URL || ''
    : 'http://localhost:5173,http://127.0.0.1:5173';
const allowedOrigins = (process.env.ALLOWED_ORIGINS || defaultOrigins)
    .split(',')
    .map(value => value.trim().replace(/\/$/, ''))
    .filter(Boolean);
app.use(cors({ origin: (origin, callback) => callback(null, !origin || !production || allowedOrigins.includes(origin)), credentials: true }));
app.use(express.json({ limit: '100kb' }));
app.use(cookieParser());
app.use('/api', (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
});
app.param('id', (request, response, next, value) => {
    const parsed = uuidParamSchema.safeParse(value);
    if (!parsed.success)
        return response.status(400).json({ message: 'The requested resource ID is invalid.' });
    request.params.id = parsed.data;
    next();
});
const studentRegistration = z.object({
    fullName: z.string().trim().min(2).max(100),
    gradeLevel: z.literal('Grade 10'),
    section: z.string().trim().min(1).max(50),
    email: z.email().trim().toLowerCase(),
    password: z.string().min(8).max(72)
});
const loginInput = z.object({ email: z.email().trim().toLowerCase(), password: z.string().min(1).max(72) });
function setSession(response, user) {
    const token = jwt.sign(user, secret, { expiresIn: '12h' });
    response.cookie('agham_session', token, { httpOnly: true, sameSite: 'lax', secure: production, maxAge: 12 * 60 * 60 * 1000 });
}
function authenticate(request, response, next) {
    try {
        response.locals.user = sessionTokenSchema.parse(jwt.verify(request.cookies.agham_session || '', secret));
        next();
    }
    catch {
        response.status(401).json({ message: 'Please sign in to continue.' });
    }
}
function requireRole(role) {
    return (request, response, next) => authenticate(request, response, async () => {
        if (response.locals.user.role !== role)
            return response.status(403).json({ message: 'You do not have permission to access this resource.' });
        try {
            if (role === 'teacher') {
                const authorized = await db.query("select 1 from users where id=$1 and role='teacher' and teacher_authorized=true", [response.locals.user.sub]);
                if (!authorized.rowCount)
                    return response.status(403).json({ message: 'This teacher account is not authorized.' });
            }
            next();
        }
        catch (error) {
            next(error);
        }
    });
}
function progressionLock(sessionNumber, pretestCompleted, previousCompleted) {
    if (!pretestCompleted)
        return 'Complete the Overall Pre-Test first.';
    if (sessionNumber > 1 && !previousCompleted)
        return `Complete Session ${sessionNumber - 1} first.`;
    return null;
}
async function studentProgressionLock(studentId, sessionNumber, queryable = db) {
    const { rows: [progress] } = await queryable.query(`select
    exists(select 1 from assessment_attempts aa join assessments a on a.id=aa.assessment_id
      where aa.student_id=$1 and aa.official and aa.submitted_at is not null and a.kind='pretest') as pretest,
    exists(select 1 from session_progress sp join learning_sessions s on s.id=sp.session_id
      where sp.student_id=$1 and s.session_number=$2 and sp.status='completed') as previous`, [studentId, sessionNumber - 1]);
    return progressionLock(sessionNumber, progress.pretest, progress.previous);
}
const unpublishedSession = 'This session has not been published by your teacher yet.';
const unassignedMode = 'Your teacher has not assigned your learning mode yet.';
const partMediaColumns = 'ma.id as media_asset_id,ma.status as media_status,ma.storage_path,ma.mime_type,ma.caption_path';
const lessonPartMedia = `left join media_assets ma on ma.lesson_part_id=lp.id
  and ma.kind=case lp.mode when 'B' then 'audio'::media_kind when 'C' then 'video'::media_kind end`;
function sessionPublicationBlock(mode, status) {
    if (!mode)
        return unassignedMode;
    return status === 'published' ? null : unpublishedSession;
}
function requiredAssessmentItems(kind) {
    return kind === 'session' ? 5 : 30;
}
async function storedMediaExists(filename) {
    if (!filename || path.basename(filename) !== filename || filename.startsWith('.'))
        return false;
    const file = await stat(path.join(mediaRoot, filename)).catch(() => null);
    return Boolean(file?.isFile() && file.size > 0);
}
async function recordingUnavailableReason(mode, asset) {
    const name = mode === 'B' ? 'Audio' : 'Video';
    if (!asset.media_status)
        return `${name} has not been uploaded.`;
    if (!asset.mime_type?.startsWith(`${name.toLowerCase()}/`) || !(await storedMediaExists(asset.storage_path))) {
        return `${name} file is missing or unavailable.`;
    }
    if (mode === 'C' && (!asset.caption_path?.toLowerCase().endsWith('.vtt') || !(await storedMediaExists(asset.caption_path)))) {
        return 'WebVTT captions are missing or unavailable.';
    }
    return asset.media_status === 'published' ? null : `${name} has not been published.`;
}
function partUnavailableReason(mode, part) {
    if (mode !== 'A')
        return recordingUnavailableReason(mode, part);
    return part.body?.trim() ? null : 'Reading text is missing.';
}
async function studentLessonParts(studentId, mode, sessionId, queryable = db) {
    const { rows } = await queryable.query(`select lp.id,lp.session_id,lp.part_number,lp.title,
    case when lp.mode='A' then lp.body end as body,lpp.completed_at,${partMediaColumns}
    from lesson_parts lp left join lesson_part_progress lpp on lpp.lesson_part_id=lp.id and lpp.student_id=$1
    ${lessonPartMedia}
    where lp.mode=$2 and ($3::uuid is null or lp.session_id=$3) order by lp.part_number`, [studentId, mode, sessionId]);
    return Promise.all(rows.map(async ({ media_status, ...part }) => {
        const unavailableReason = await partUnavailableReason(mode, { ...part, media_status });
        const state = { available: unavailableReason === null, unavailableReason };
        return unavailableReason
            ? { ...part, ...state, storage_path: null, caption_path: null, media_asset_id: null, mime_type: null }
            : { ...part, ...state };
    }));
}
function lessonAvailability(mode, parts) {
    const missingParts = parts.flatMap(({ part_number, title, unavailableReason }) => unavailableReason ? [{ part_number, title, reason: unavailableReason }] : []);
    const name = mode === 'A' ? 'reading' : mode === 'B' ? 'audio' : 'video';
    const contentUnavailableReason = !parts.length ? `No ${name} parts are configured for this session.`
        : missingParts.length ? `Required ${name} is unavailable for ${missingParts.length} of ${parts.length} parts.` : null;
    return { contentUnavailableReason, missingParts };
}
async function sessionAssessmentBlock(queryable, studentId, mode, session) {
    if (!mode)
        return { status: 409, message: unassignedMode };
    if (session.session_status !== 'published')
        return { status: 409, message: unpublishedSession };
    const locked = await studentProgressionLock(studentId, session.session_number, queryable);
    if (locked)
        return { status: 403, message: locked };
    const parts = await studentLessonParts(studentId, mode, session.session_id, queryable);
    const { contentUnavailableReason: unavailable } = lessonAvailability(mode, parts);
    if (unavailable)
        return { status: 409, message: unavailable };
    if (parts.some(part => !part.completed_at))
        return { status: 409, message: 'Complete every required learning part first.' };
    if (mode === 'A') {
        const pending = await queryable.query(`select 1 from story_checks sc
      where sc.session_id=$2 and not exists(select 1 from story_check_responses scr
        where scr.story_check_id=sc.id and scr.student_id=$1) limit 1`, [studentId, session.session_id]);
        if (pending.rowCount)
            return { status: 409, message: 'Complete every story check first.' };
    }
    return null;
}
app.get('/media/:filename', authenticate, async (request, response, next) => {
    try {
        const user = response.locals.user;
        const filename = request.params.filename;
        if (typeof filename !== 'string')
            return response.sendStatus(404);
        const { rows: [asset] } = await db.query(`select ma.*,ma.status as media_status,lp.mode,s.status as session_status,s.session_number,
      u.learning_mode,u.teacher_authorized from media_assets ma
      join users u on u.id=$1 and u.role=$2
      left join lesson_parts lp on lp.id=ma.lesson_part_id
      left join learning_sessions s on s.id=lp.session_id
      where ma.storage_path=$3 or ma.caption_path=$3`, [user.sub, user.role, filename]);
        if (!asset)
            return response.sendStatus(404);
        if (user.role === 'teacher') {
            if (!asset.teacher_authorized || !(await storedMediaExists(filename)))
                return response.sendStatus(404);
        }
        else {
            const expectedKind = asset.mode === 'B' ? 'audio' : 'video';
            if (!['B', 'C'].includes(asset.mode) || asset.learning_mode !== asset.mode || asset.kind !== expectedKind
                || (filename === asset.caption_path && asset.kind !== 'video')
                || asset.session_status !== 'published' || asset.media_status !== 'published'
                || await studentProgressionLock(user.sub, asset.session_number)
                || await recordingUnavailableReason(asset.mode, asset))
                return response.sendStatus(404);
        }
        response.setHeader('Cache-Control', 'private, no-store');
        response.sendFile(filename, { root: mediaRoot, cacheControl: false }, error => {
            if (!error)
                return;
            if (response.headersSent)
                return next(error);
            response.sendStatus('status' in error && typeof error.status === 'number' ? error.status : 404);
        });
    }
    catch (error) {
        next(error);
    }
});
const profileColumns = 'id, full_name, role, grade_level, section, teacher_authorized, research_id, learning_mode';
app.get('/api/health', async (_request, response, next) => {
    try {
        await db.query('select 1');
        response.json({ ok: true });
    }
    catch (error) {
        next(error);
    }
});
app.post('/api/auth/register', async (request, response, next) => {
    try {
        const input = studentRegistration.parse(request.body);
        const passwordHash = await bcrypt.hash(input.password, 12);
        const result = await db.query(`insert into users (email, password_hash, full_name, role, grade_level, section)
       values ($1, $2, $3, 'student', $4, $5)
       returning ${profileColumns}`, [input.email, passwordHash, input.fullName, input.gradeLevel, input.section]);
        const profile = result.rows[0];
        setSession(response, { sub: profile.id, role: profile.role });
        response.status(201).json({ profile });
    }
    catch (error) {
        if (typeof error === 'object' && error && 'code' in error && error.code === '23505')
            return response.status(409).json({ message: 'An account with that email already exists.' });
        next(error);
    }
});
app.post('/api/auth/login', async (request, response, next) => {
    try {
        const input = loginInput.parse(request.body);
        const result = await db.query(`select ${profileColumns}, password_hash from users where email = $1`, [input.email]);
        const user = result.rows[0];
        if (!user || !(await bcrypt.compare(input.password, user.password_hash)))
            return response.status(401).json({ message: 'Incorrect email or password.' });
        if (user.role === 'teacher' && !user.teacher_authorized)
            return response.status(403).json({ message: 'This teacher account is not authorized.' });
        delete user.password_hash;
        setSession(response, { sub: user.id, role: user.role });
        response.json({ profile: user });
    }
    catch (error) {
        next(error);
    }
});
app.get('/api/auth/me', authenticate, async (_request, response) => {
    const result = await db.query(`select ${profileColumns} from users where id = $1`, [response.locals.user.sub]);
    if (!result.rows[0])
        return response.status(401).json({ message: 'Account no longer exists.' });
    response.json({ profile: result.rows[0] });
});
app.post('/api/auth/logout', (_request, response) => {
    response.clearCookie('agham_session', { httpOnly: true, sameSite: 'lax', secure: production });
    response.json({ ok: true });
});
app.get('/api/student/dashboard', requireRole('student'), async (_request, response, next) => {
    try {
        const studentId = response.locals.user.sub;
        const profile = await db.query(`select ${profileColumns} from users where id=$1`, [studentId]);
        if (!profile.rows[0])
            return response.status(401).json({ message: 'Account no longer exists.' });
        const mode = profile.rows[0].learning_mode;
        const assessmentState = await db.query(`with kinds(kind) as (values ('pretest'::assessment_kind),('posttest'::assessment_kind))
      select a.id,a.kind,a.status,count(q.id)::int as item_count,
      count(q.id) filter(where q.correct_option is null)::int as missing_keys,
      exists(select 1 from assessment_attempts aa where aa.assessment_id=a.id and aa.student_id=$1 and aa.official and aa.submitted_at is not null) as completed,
      (select aa.score from assessment_attempts aa where aa.assessment_id=a.id and aa.student_id=$1 and aa.official and aa.submitted_at is not null) as score,
      (select aa.total_items from assessment_attempts aa where aa.assessment_id=a.id and aa.student_id=$1 and aa.official and aa.submitted_at is not null) as total_items,
      (select aa.percentage from assessment_attempts aa where aa.assessment_id=a.id and aa.student_id=$1 and aa.official and aa.submitted_at is not null) as percentage
      from kinds join lateral (
        select candidate.* from assessments candidate
        where candidate.kind=kinds.kind and candidate.session_id is null and (
          (candidate.active_for_students and candidate.status='published') or
          exists(select 1 from assessment_attempts prior where prior.assessment_id=candidate.id and prior.student_id=$1 and prior.official and prior.submitted_at is not null)
        )
        order by exists(select 1 from assessment_attempts prior where prior.assessment_id=candidate.id and prior.student_id=$1 and prior.official and prior.submitted_at is not null) desc,
          candidate.active_for_students desc,candidate.created_at desc limit 1
      ) a on true left join assessment_questions q on q.assessment_id=a.id
      group by a.id,a.kind,a.status order by a.kind`, [studentId]);
        const sessions = await db.query(`select s.id,s.session_number,s.title,s.objective,s.status,
      coalesce(sp.status,'not_started') as progress_status,sp.last_part_number,sp.completed_at,
      aa.score,aa.total_items
      from learning_sessions s
      left join session_progress sp on sp.session_id=s.id and sp.student_id=$1
      left join lateral (
        select attempt.score,attempt.total_items from assessment_attempts attempt
        join assessments a on a.id=attempt.assessment_id and a.kind='session'
        where a.session_id=s.id and attempt.student_id=$1 and attempt.official and attempt.submitted_at is not null
        order by attempt.submitted_at desc limit 1
      ) aa on true
      order by s.session_number`, [studentId]);
        const parts = mode ? await studentLessonParts(studentId, mode, null) : [];
        const completed = sessions.rows.filter(item => item.progress_status === 'completed').length;
        const completedNumbers = new Set(sessions.rows.filter(item => item.progress_status === 'completed').map(item => item.session_number));
        const pretest = assessmentState.rows.find(item => item.kind === 'pretest');
        const summaries = sessions.rows.map(item => {
            const progressionBlock = progressionLock(item.session_number, Boolean(pretest?.completed), completedNumbers.has(item.session_number - 1));
            const lockedReason = sessionPublicationBlock(mode, item.status) ?? progressionBlock;
            const availability = mode && item.status === 'published'
                ? lessonAvailability(mode, parts.filter(part => part.session_id === item.id))
                : { contentUnavailableReason: null, missingParts: [] };
            return {
                ...item,
                unlocked: !progressionBlock,
                lockedReason,
                accessStatus: lockedReason ? 'locked' : availability.contentUnavailableReason ? 'content_unavailable' : 'available',
                ...availability
            };
        });
        response.json({ profile: profile.rows[0], pretest, posttest: assessmentState.rows.find(item => item.kind === 'posttest'), sessions: summaries, completedSessions: completed, completionPercentage: completed / 8 * 100 });
    }
    catch (error) {
        next(error);
    }
});
app.get('/api/student/results', requireRole('student'), async (_request, response, next) => {
    try {
        const studentId = response.locals.user.sub;
        const overall = await db.query(`with kinds(kind) as (values ('pretest'::assessment_kind),('posttest'::assessment_kind))
      select kinds.kind,attempt.score,attempt.total_items,attempt.percentage,attempt.submitted_at
      from kinds left join lateral (
        select aa.score,aa.total_items,aa.percentage,aa.submitted_at
        from assessment_attempts aa join assessments a on a.id=aa.assessment_id
        where aa.student_id=$1 and aa.official and aa.submitted_at is not null and a.kind=kinds.kind
        order by aa.submitted_at desc limit 1
      ) attempt on true order by kinds.kind`, [studentId]);
        const sessions = await db.query(`select s.session_number,s.title,aa.score,aa.total_items,aa.percentage,aa.submitted_at
      from learning_sessions s left join assessments a on a.session_id=s.id and a.kind='session'
      left join assessment_attempts aa on aa.assessment_id=a.id and aa.student_id=$1 and aa.official
      order by s.session_number`, [studentId]);
        const pre = overall.rows.find(item => item.kind === 'pretest');
        const post = overall.rows.find(item => item.kind === 'posttest');
        response.json({ pretest: pre ?? null, posttest: post ?? null, improvement: pre?.percentage != null && post?.percentage != null ? Number(post.percentage) - Number(pre.percentage) : null, sessions: sessions.rows });
    }
    catch (error) {
        next(error);
    }
});
app.get('/api/student/sessions/:number', requireRole('student'), async (request, response, next) => {
    try {
        const sessionNumber = Number(request.params.number);
        if (!Number.isInteger(sessionNumber) || sessionNumber < 1 || sessionNumber > 8)
            return response.status(400).json({ message: 'Invalid session number.' });
        const studentId = response.locals.user.sub;
        const student = await db.query('select learning_mode from users where id=$1', [studentId]);
        const mode = student.rows[0]?.learning_mode;
        const session = await db.query(`select s.*,exists(select 1 from session_progress sp
      where sp.session_id=s.id and sp.student_id=$2 and sp.status='completed') as completed
      from learning_sessions s where s.session_number=$1`, [sessionNumber, studentId]);
        const block = sessionPublicationBlock(mode, session.rows[0]?.status);
        if (block)
            return response.status(409).json({ accessStatus: 'locked', message: block });
        const locked = await studentProgressionLock(studentId, sessionNumber);
        if (locked)
            return response.status(403).json({ accessStatus: 'locked', message: locked });
        const parts = await studentLessonParts(studentId, mode, session.rows[0].id);
        const vocabulary = await db.query('select id,term,simple_meaning,example,bisaya,tagalog from vocabulary_terms where session_id=$1 order by term', [session.rows[0].id]);
        const checks = mode === 'A' ? await db.query(`select sc.*,scr.response_text,scr.submitted_at from story_checks sc left join story_check_responses scr on scr.story_check_id=sc.id and scr.student_id=$1 where sc.session_id=$2 order by sc.position`, [studentId, session.rows[0].id]) : { rows: [] };
        const assessment = await db.query(`select a.id,a.status,count(q.id)::int item_count,count(q.id) filter(where q.correct_option is null)::int missing_keys from assessments a left join assessment_questions q on q.assessment_id=a.id
      where a.session_id=$1 and a.kind='session' group by a.id
      order by (a.status='published') desc,a.created_at desc,a.id limit 1`, [session.rows[0].id]);
        const availability = lessonAvailability(mode, parts);
        const { completed, ...sessionData } = session.rows[0];
        response.json({
            session: sessionData, sessionCompleted: completed, mode, parts, vocabulary: vocabulary.rows, storyChecks: checks.rows, assessment: assessment.rows[0] ?? null,
            accessStatus: availability.contentUnavailableReason ? 'content_unavailable' : 'available',
            ...availability, missingMedia: mode !== 'A' && Boolean(availability.contentUnavailableReason)
        });
    }
    catch (error) {
        next(error);
    }
});
app.post('/api/student/parts/:id/complete', requireRole('student'), async (request, response, next) => {
    const client = await db.connect();
    try {
        const studentId = response.locals.user.sub;
        const input = z.object({ playbackSeconds: z.number().min(0).max(99999999).default(0) }).parse(request.body ?? {});
        await client.query('begin');
        const { rows: [user] } = await client.query('select learning_mode from users where id=$1 for update', [studentId]);
        const { rows: [part] } = await client.query(`select lp.id,lp.part_number,lp.session_id,lp.mode,lp.body,s.session_number,s.status,${partMediaColumns}
      from lesson_parts lp join learning_sessions s on s.id=lp.session_id
      ${lessonPartMedia} where lp.id=$1 for share of s,lp`, [request.params.id]);
        const locked = part && await studentProgressionLock(studentId, part.session_number, client);
        if (!part || !user?.learning_mode || user.learning_mode !== part.mode || locked || part.status !== 'published') {
            await client.query('rollback');
            return response.status(403).json({ message: 'This lesson part is locked or outside your assigned learning mode.' });
        }
        const unavailable = await partUnavailableReason(part.mode, part);
        if (unavailable || (part.mode !== 'A' && input.playbackSeconds <= 0)) {
            await client.query('rollback');
            return response.status(409).json({ message: unavailable ?? 'Finish playing the recording before completing this part.' });
        }
        if (part.mode !== 'A') {
            // Replays and retries must preserve the original learning record, including playback time.
            const completed = await client.query(`select 1 from lesson_part_progress where student_id=$1 and lesson_part_id=$2
        union all select 1 from session_progress where student_id=$1 and session_id=$3 and status='completed' limit 1`, [studentId, part.id, part.session_id]);
            if (completed.rowCount) {
                await client.query('commit');
                return response.json({ ok: true });
            }
        }
        await client.query(`insert into lesson_part_progress(student_id,lesson_part_id,playback_seconds) values($1,$2,$3) on conflict(student_id,lesson_part_id) do update set playback_seconds=greatest(lesson_part_progress.playback_seconds,excluded.playback_seconds)`, [studentId, part.id, input.playbackSeconds]);
        await client.query(`insert into session_progress(student_id,session_id,status,started_at,last_part_number) values($1,$2,'in_progress',now(),$3)
      on conflict(student_id,session_id) do update set status=case when session_progress.status='completed' then 'completed'::progress_status else 'in_progress'::progress_status end,last_part_number=greatest(session_progress.last_part_number,excluded.last_part_number),started_at=coalesce(session_progress.started_at,now())`, [studentId, part.session_id, part.part_number]);
        await client.query('commit');
        response.json({ ok: true });
    }
    catch (error) {
        await client.query('rollback');
        next(error);
    }
    finally {
        client.release();
    }
});
app.post('/api/student/story-checks/:id', requireRole('student'), async (request, response, next) => {
    try {
        const input = z.object({ response: z.string().trim().min(1).max(2000) }).parse(request.body);
        const studentId = response.locals.user.sub;
        const { rows: [check] } = await db.query(`select s.session_number from story_checks sc
      join learning_sessions s on s.id=sc.session_id and s.status='published'
      join users u on u.id=$2 and u.learning_mode='A' where sc.id=$1`, [request.params.id, studentId]);
        if (!check || await studentProgressionLock(studentId, check.session_number))
            return response.status(403).json({ message: 'This story check is locked.' });
        await db.query(`insert into story_check_responses(student_id,story_check_id,response_text) values($1,$2,$3)
      on conflict(student_id,story_check_id) do update set response_text=excluded.response_text,submitted_at=now()`, [studentId, request.params.id, input.response]);
        response.json({ ok: true });
    }
    catch (error) {
        next(error);
    }
});
app.get('/api/student/assessments/:id', requireRole('student'), async (request, response, next) => {
    try {
        const studentId = response.locals.user.sub;
        const assessment = await db.query(`select a.*,s.session_number,s.status as session_status from assessments a left join learning_sessions s on s.id=a.session_id where a.id=$1`, [request.params.id]);
        const item = assessment.rows[0];
        if (!item || item.status !== 'published')
            return response.status(409).json({ message: 'This assessment is not available yet.' });
        if (item.kind === 'pretest' || item.kind === 'posttest') {
            const historical = await db.query(`select aa.assessment_id from assessment_attempts aa join assessments a on a.id=aa.assessment_id
        where aa.student_id=$1 and aa.official and aa.submitted_at is not null and a.kind=$2
        order by aa.submitted_at desc limit 1`, [studentId, item.kind]);
            if (historical.rows[0] ? historical.rows[0].assessment_id !== item.id : !item.active_for_students) {
                return response.status(409).json({ message: 'This assessment version is not assigned to your learning record.' });
            }
        }
        if (item.kind === 'pretest') {
            const mode = await db.query('select learning_mode from users where id=$1', [studentId]);
            if (!mode.rows[0]?.learning_mode)
                return response.status(409).json({ message: 'Your teacher must assign your learning mode first.' });
        }
        if (item.kind === 'session') {
            const mode = await db.query('select learning_mode from users where id=$1', [studentId]);
            const block = await sessionAssessmentBlock(db, studentId, mode.rows[0]?.learning_mode, item);
            if (block)
                return response.status(block.status).json({ message: block.message });
        }
        if (item.kind === 'posttest') {
            const completed = await db.query(`select 1 from session_progress sp join learning_sessions s on s.id=sp.session_id where sp.student_id=$1 and s.session_number=8 and sp.status='completed'`, [studentId]);
            if (!completed.rowCount)
                return response.status(403).json({ message: 'Complete Session 8 first.' });
        }
        const questions = await db.query('select id,position,prompt,options,correct_option is not null as keyed from assessment_questions where assessment_id=$1 order by position', [item.id]);
        if (questions.rowCount !== requiredAssessmentItems(item.kind) || questions.rows.some(question => !question.keyed)) {
            return response.status(409).json({ message: 'This assessment is incomplete or still awaiting teacher approval.' });
        }
        response.json({
            assessment: { id: item.id, kind: item.kind, title: item.title, sessionNumber: item.session_number },
            questions: questions.rows.map(({ id, position, prompt, options }) => ({ id, position, prompt, options }))
        });
    }
    catch (error) {
        next(error);
    }
});
app.post('/api/student/assessments/:id/submit', requireRole('student'), async (request, response, next) => {
    const client = await db.connect();
    try {
        const input = z.object({ answers: z.array(z.object({ questionId: z.string().uuid(), selectedOption: z.number().int().min(0).max(3) })) }).parse(request.body);
        const studentId = response.locals.user.sub;
        await client.query('begin');
        const studentLock = await client.query("select learning_mode from users where id=$1 and role='student' for update", [studentId]);
        if (!studentLock.rowCount) {
            await client.query('rollback');
            return response.status(401).json({ message: 'Account no longer exists.' });
        }
        const assessment = await client.query(`select a.*,s.session_number,s.status as session_status
      from assessments a left join learning_sessions s on s.id=a.session_id
      where a.id=$1 and a.status='published' for share of a`, [request.params.id]);
        const item = assessment.rows[0];
        if (!item) {
            await client.query('rollback');
            return response.status(409).json({ message: 'This assessment is not available.' });
        }
        if (item.kind === 'pretest' || item.kind === 'posttest') {
            const historical = await client.query(`select aa.assessment_id from assessment_attempts aa join assessments a on a.id=aa.assessment_id
        where aa.student_id=$1 and aa.official and aa.submitted_at is not null and a.kind=$2
        order by aa.submitted_at desc limit 1`, [studentId, item.kind]);
            if (historical.rows[0] ? historical.rows[0].assessment_id !== item.id : !item.active_for_students) {
                await client.query('rollback');
                return response.status(409).json({ message: 'This assessment version is not assigned to your learning record.' });
            }
        }
        const mode = studentLock.rows[0].learning_mode;
        if (item.kind === 'pretest' && !mode) {
            await client.query('rollback');
            return response.status(409).json({ message: 'Your teacher must assign your learning mode first.' });
        }
        if (item.kind === 'session') {
            const block = await sessionAssessmentBlock(client, studentId, mode, item);
            if (block) {
                await client.query('rollback');
                return response.status(block.status).json({ message: block.message });
            }
        }
        if (item.kind === 'posttest') {
            const completed = await client.query(`select 1 from session_progress sp join learning_sessions s on s.id=sp.session_id where sp.student_id=$1 and s.session_number=8 and sp.status='completed'`, [studentId]);
            if (!completed.rowCount) {
                await client.query('rollback');
                return response.status(403).json({ message: 'Complete Session 8 first.' });
            }
        }
        const previous = item.kind === 'pretest' || item.kind === 'posttest'
            ? await client.query(`select 1 from assessment_attempts aa join assessments a on a.id=aa.assessment_id
          where aa.student_id=$1 and aa.official and a.kind=$2 limit 1`, [studentId, item.kind])
            : await client.query('select 1 from assessment_attempts where student_id=$1 and assessment_id=$2 and official', [studentId, item.id]);
        if (previous.rowCount) {
            await client.query('rollback');
            return response.status(409).json({ message: 'Your official attempt has already been submitted.' });
        }
        const questions = await client.query('select id,correct_option from assessment_questions where assessment_id=$1 order by position for share', [item.id]);
        if (questions.rowCount !== requiredAssessmentItems(item.kind) || questions.rows.some(question => question.correct_option === null) || input.answers.length !== questions.rowCount) {
            await client.query('rollback');
            return response.status(409).json({ message: 'This assessment is incomplete or still awaiting teacher approval.' });
        }
        const selected = new Map(input.answers.map(answer => [answer.questionId, answer.selectedOption]));
        if (questions.rows.some(question => !selected.has(question.id))) {
            await client.query('rollback');
            return response.status(400).json({ message: 'Every question must be answered.' });
        }
        const score = questions.rows.filter(question => selected.get(question.id) === question.correct_option).length;
        const attempt = await client.query(`insert into assessment_attempts(student_id,assessment_id,official,submitted_at,score,total_items,percentage,content_version_id)
      values($1,$2,true,now(),$3,$4,$5,$6) returning id`, [studentId, item.id, score, questions.rowCount, score / questions.rowCount * 100, item.content_version_id]);
        for (const question of questions.rows)
            await client.query(`insert into assessment_answers(attempt_id,question_id,selected_option,is_correct) values($1,$2,$3,$4)`, [attempt.rows[0].id, question.id, selected.get(question.id), selected.get(question.id) === question.correct_option]);
        if (item.kind === 'session')
            await client.query(`insert into session_progress(student_id,session_id,status,started_at,learning_completed_at,completed_at) values($1,$2,'completed',now(),now(),now())
      on conflict(student_id,session_id) do update set status='completed',learning_completed_at=coalesce(session_progress.learning_completed_at,now()),completed_at=now()`, [studentId, item.session_id]);
        await client.query('commit');
        response.json({ score, total: questions.rowCount, percentage: score / questions.rowCount * 100 });
    }
    catch (error) {
        await client.query('rollback');
        next(error);
    }
    finally {
        client.release();
    }
});
app.get('/api/teacher/students', requireRole('teacher'), async (_request, response, next) => {
    try {
        const result = await db.query(`select u.id,u.research_id,u.full_name,u.grade_level,u.section,u.learning_mode,
      count(sp.session_id) filter(where sp.status='completed')::int as sessions_completed
      from users u left join session_progress sp on sp.student_id=u.id where u.role='student'
      group by u.id order by u.section,u.full_name`);
        response.json({ students: result.rows });
    }
    catch (error) {
        next(error);
    }
});
app.get('/api/teacher/export.csv', requireRole('teacher'), async (_request, response, next) => {
    try {
        const result = await db.query(`select u.research_id,u.learning_mode,u.grade_level,u.section,
      (select aa.score from assessment_attempts aa join assessments a on a.id=aa.assessment_id where aa.student_id=u.id and aa.official and aa.submitted_at is not null and a.kind='pretest' order by aa.submitted_at desc limit 1) as pretest_score,
      (select aa.percentage from assessment_attempts aa join assessments a on a.id=aa.assessment_id where aa.student_id=u.id and aa.official and aa.submitted_at is not null and a.kind='pretest' order by aa.submitted_at desc limit 1) as pretest_percent,
      (select aa.score from assessment_attempts aa join assessments a on a.id=aa.assessment_id where aa.student_id=u.id and aa.official and aa.submitted_at is not null and a.kind='posttest' order by aa.submitted_at desc limit 1) as posttest_score,
      (select aa.percentage from assessment_attempts aa join assessments a on a.id=aa.assessment_id where aa.student_id=u.id and aa.official and aa.submitted_at is not null and a.kind='posttest' order by aa.submitted_at desc limit 1) as posttest_percent,
      count(sp.session_id) filter(where sp.status='completed')::int as sessions_completed
      from users u left join session_progress sp on sp.student_id=u.id where u.role='student' group by u.id order by u.research_id`);
        const columns = ['research_id', 'learning_mode', 'grade_level', 'section', 'sessions_completed', 'pretest_score', 'pretest_percent', 'posttest_score', 'posttest_percent'];
        const escape = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
        const csv = [columns.join(','), ...result.rows.map(row => columns.map(column => escape(row[column])).join(','))].join('\r\n');
        response.type('text/csv').attachment('scisense-research-results.csv').send(csv);
    }
    catch (error) {
        next(error);
    }
});
app.patch('/api/teacher/students/:id/mode', requireRole('teacher'), async (request, response, next) => {
    const client = await db.connect();
    try {
        const input = z.object({ mode: z.enum(['A', 'B', 'C']), reason: z.string().trim().max(500).optional() }).parse(request.body);
        await client.query('begin');
        const student = await client.query("select learning_mode from users where id=$1 and role='student' for update", [request.params.id]);
        if (!student.rows[0]) {
            await client.query('rollback');
            return response.status(404).json({ message: 'Student not found.' });
        }
        const started = await client.query('select 1 from session_progress where student_id=$1 and status<>\'not_started\' limit 1', [request.params.id]);
        if (started.rowCount && student.rows[0].learning_mode && student.rows[0].learning_mode !== input.mode) {
            await client.query('rollback');
            return response.status(409).json({ message: 'Mode cannot be changed after the intervention has started.' });
        }
        await client.query('update users set learning_mode=$1,updated_at=now() where id=$2', [input.mode, request.params.id]);
        await client.query('insert into mode_assignment_audit(student_id,previous_mode,assigned_mode,assigned_by,reason) values($1,$2,$3,$4,$5)', [request.params.id, student.rows[0].learning_mode, input.mode, response.locals.user.sub, input.reason || null]);
        await client.query('commit');
        response.json({ ok: true });
    }
    catch (error) {
        await client.query('rollback');
        next(error);
    }
    finally {
        client.release();
    }
});
app.get('/api/teacher/content-readiness', requireRole('teacher'), async (_request, response, next) => {
    try {
        const sessions = await db.query(`select s.id,s.session_number,s.title,s.status,
      count(distinct lp.id) filter(where lp.mode='A')::int as read_parts,
      count(distinct lp.id) filter(where lp.mode='B')::int as audio_parts,
      count(distinct lp.id) filter(where lp.mode='C')::int as video_parts,
      a.id as assessment_id,
      count(distinct q.id)::int as assessment_items,
      count(distinct q.id) filter(where q.correct_option is null)::int as missing_keys
      from learning_sessions s left join lesson_parts lp on lp.session_id=s.id
      left join lateral (select candidate.id from assessments candidate where candidate.session_id=s.id and candidate.kind='session' order by candidate.created_at desc limit 1) a on true
      left join assessment_questions q on q.assessment_id=a.id
      group by s.id,a.id order by s.session_number`);
        const overall = await db.query(`select a.id,a.kind,a.status,a.active_for_students,a.created_at,
      cv.source_version,cv.source_name,count(distinct q.id)::int item_count,
      count(distinct q.id) filter(where q.correct_option is null)::int missing_keys,
      count(distinct aa.id) filter(where aa.official)::int official_attempts
      from assessments a
      left join content_versions cv on cv.id=a.content_version_id
      left join assessment_questions q on q.assessment_id=a.id
      left join assessment_attempts aa on aa.assessment_id=a.id
      where a.kind in('pretest','posttest')
      group by a.id,cv.source_version,cv.source_name
      order by a.kind,a.created_at desc`);
        const [audio, video] = await Promise.all([studentLessonParts(null, 'B', null), studentLessonParts(null, 'C', null)]);
        response.json({ sessions: sessions.rows.map(session => ({
                ...session,
                audio_assets: audio.filter(part => part.session_id === session.id && part.available).length,
                video_assets: video.filter(part => part.session_id === session.id && part.available).length
            })), overall: overall.rows });
    }
    catch (error) {
        next(error);
    }
});
app.get('/api/teacher/sessions/:number/preview', requireRole('teacher'), async (request, response, next) => {
    try {
        const sessionNumber = Number(request.params.number);
        if (!Number.isInteger(sessionNumber) || sessionNumber < 1 || sessionNumber > 8)
            return response.status(400).json({ message: 'Invalid session number.' });
        const session = await db.query('select id,session_number,title,objective,status from learning_sessions where session_number=$1', [sessionNumber]);
        if (!session.rows[0])
            return response.status(404).json({ message: 'Session not found.' });
        const sessionId = session.rows[0].id;
        const parts = await db.query(`select id,part_number,title,body,source_locator
      from lesson_parts where session_id=$1 and mode='A' order by part_number`, [sessionId]);
        const vocabulary = await db.query(`select id,term,simple_meaning,example,bisaya,tagalog,source_locator
      from vocabulary_terms where session_id=$1 order by term`, [sessionId]);
        const storyChecks = await db.query(`select id,position,prompt,source_locator
      from story_checks where session_id=$1 order by position`, [sessionId]);
        const assessment = await db.query(`select a.id,a.title,a.status,a.content_version_id
      from assessments a where a.session_id=$1 and a.kind='session' order by a.created_at desc limit 1`, [sessionId]);
        const questions = assessment.rows[0]
            ? await db.query(`select id,position,prompt,options,correct_option,explanation,source_locator
          from assessment_questions where assessment_id=$1 order by position`, [assessment.rows[0].id])
            : { rows: [] };
        response.json({
            preview: true,
            persisted: false,
            session: session.rows[0],
            parts: parts.rows,
            vocabulary: vocabulary.rows,
            storyChecks: storyChecks.rows,
            assessment: assessment.rows[0] ?? null,
            questions: questions.rows
        });
    }
    catch (error) {
        next(error);
    }
});
app.get('/api/teacher/sessions/:number/media', requireRole('teacher'), async (request, response, next) => {
    try {
        const sessionNumber = Number(request.params.number);
        if (!Number.isInteger(sessionNumber) || sessionNumber < 1 || sessionNumber > 8)
            return response.status(400).json({ message: 'Invalid session number.' });
        const result = await db.query(`select s.session_number,s.title,lp.id as part_id,lp.mode,lp.part_number,lp.title as part_title,
      ma.id as asset_id,ma.kind,ma.original_name,ma.mime_type,ma.caption_path,ma.status,ma.uploaded_at
      from learning_sessions s join lesson_parts lp on lp.session_id=s.id and lp.mode in('B','C')
      left join media_assets ma on ma.lesson_part_id=lp.id and ma.kind=case when lp.mode='B' then 'audio'::media_kind else 'video'::media_kind end
      where s.session_number=$1 order by lp.mode,lp.part_number`, [sessionNumber]);
        if (!result.rowCount)
            return response.status(404).json({ message: 'Session media outline not found.' });
        response.json({ sessionNumber: result.rows[0].session_number, title: result.rows[0].title, parts: result.rows });
    }
    catch (error) {
        next(error);
    }
});
app.post('/api/teacher/parts/:id/media', requireRole('teacher'), upload.single('file'), async (request, response, next) => {
    try {
        if (!request.file)
            return response.status(400).json({ message: 'Choose an audio or video file.' });
        const part = await db.query(`select lp.id,lp.session_id,lp.mode from lesson_parts lp where lp.id=$1 and lp.mode in('B','C')`, [request.params.id]);
        if (!part.rows[0])
            return response.status(404).json({ message: 'Audio/video lesson part not found.' });
        const expected = part.rows[0].mode === 'B' ? 'audio' : 'video';
        if (!request.file.mimetype.startsWith(`${expected}/`))
            return response.status(400).json({ message: `This part requires a real ${expected} file.` });
        const result = await db.query(`insert into media_assets(session_id,lesson_part_id,kind,original_name,storage_path,mime_type,status,uploaded_by)
      values($1,$2,$3,$4,$5,$6,'draft',$7)
      on conflict(lesson_part_id,kind) where lesson_part_id is not null do update set original_name=excluded.original_name,storage_path=excluded.storage_path,mime_type=excluded.mime_type,status='draft',uploaded_by=excluded.uploaded_by,uploaded_at=now()
      returning id,status`, [part.rows[0].session_id, part.rows[0].id, expected, request.file.originalname, request.file.filename, request.file.mimetype, response.locals.user.sub]);
        response.status(201).json({ asset: result.rows[0] });
    }
    catch (error) {
        next(error);
    }
});
app.post('/api/teacher/media/:id/publish', requireRole('teacher'), async (request, response, next) => {
    try {
        const asset = await db.query('select id,kind,storage_path,caption_path from media_assets where id=$1', [request.params.id]);
        if (!asset.rows[0])
            return response.status(404).json({ message: 'Media asset not found.' });
        const { kind, storage_path, caption_path } = asset.rows[0];
        if (!(await storedMediaExists(storage_path)))
            return response.status(409).json({ message: 'Upload the media file before publishing this asset.' });
        if (kind === 'video' && (!caption_path?.toLowerCase().endsWith('.vtt') || !(await storedMediaExists(caption_path))))
            return response.status(409).json({ message: 'Upload a WebVTT caption file before publishing this video.' });
        const result = await db.query("update media_assets set status='published' where id=$1 and storage_path=$2 and caption_path is not distinct from $3 returning id", [request.params.id, storage_path, caption_path]);
        if (!result.rowCount)
            return response.status(409).json({ message: 'This media asset changed. Reload and review it before publishing.' });
        response.json({ ok: true });
    }
    catch (error) {
        next(error);
    }
});
app.post('/api/teacher/media/:id/caption', requireRole('teacher'), upload.single('file'), async (request, response, next) => {
    try {
        if (!request.file || path.extname(request.file.originalname).toLowerCase() !== '.vtt')
            return response.status(400).json({ message: 'Choose a valid WebVTT (.vtt) caption file.' });
        const result = await db.query("update media_assets set caption_path=$1,status='draft' where id=$2 and kind='video' returning id,caption_path", [request.file.filename, request.params.id]);
        if (!result.rowCount)
            return response.status(404).json({ message: 'Video asset not found.' });
        response.json({ asset: result.rows[0] });
    }
    catch (error) {
        next(error);
    }
});
app.get('/api/teacher/assessments/:id', requireRole('teacher'), async (request, response, next) => {
    try {
        const assessment = await db.query(`select a.id,a.kind,a.title,a.status,a.session_id,a.active_for_students,
      cv.source_name,cv.source_version,
      (cv.source_name='SCISENSE Science 10 official overall instruments') as official_source
      from assessments a left join content_versions cv on cv.id=a.content_version_id where a.id=$1`, [request.params.id]);
        if (!assessment.rows[0])
            return response.status(404).json({ message: 'Assessment not found.' });
        const questions = await db.query('select id,position,source_question_number,prompt,options,correct_option,explanation,source_locator from assessment_questions where assessment_id=$1 order by position', [request.params.id]);
        response.json({ assessment: assessment.rows[0], questions: questions.rows });
    }
    catch (error) {
        next(error);
    }
});
app.put('/api/teacher/assessments/:id/questions', requireRole('teacher'), async (request, response, next) => {
    const client = await db.connect();
    try {
        const input = z.object({ questions: z.array(z.object({ prompt: z.string().trim().min(1), options: z.array(z.string().trim().min(1)).length(4), correctOption: z.number().int().min(0).max(3), explanation: z.string().trim().optional() })).min(1).max(40) }).parse(request.body);
        await client.query('begin');
        const assessment = await client.query(`select a.id,a.kind,a.status,cv.source_name
      from assessments a left join content_versions cv on cv.id=a.content_version_id where a.id=$1 for update of a`, [request.params.id]);
        if (!assessment.rows[0]) {
            await client.query('rollback');
            return response.status(404).json({ message: 'Assessment not found.' });
        }
        if (assessment.rows[0].source_name === 'SCISENSE Science 10 official overall instruments') {
            await client.query('rollback');
            return response.status(409).json({ message: 'Official source instruments cannot be replaced through browser upload. Review and publish the versioned import instead.' });
        }
        const attempts = await client.query('select 1 from assessment_attempts where assessment_id=$1 and official limit 1', [request.params.id]);
        if (attempts.rowCount) {
            await client.query('rollback');
            return response.status(409).json({ message: 'Official attempts exist, so this assessment version cannot be edited.' });
        }
        await client.query('delete from assessment_questions where assessment_id=$1', [request.params.id]);
        for (let index = 0; index < input.questions.length; index++) {
            const question = input.questions[index];
            await client.query(`insert into assessment_questions(assessment_id,position,prompt,options,correct_option,explanation,source_locator)
        values($1,$2,$3,$4,$5,$6,'Teacher-approved import')`, [request.params.id, index + 1, question.prompt, JSON.stringify(question.options), question.correctOption, question.explanation || null]);
        }
        await client.query("update assessments set status='draft',approved_by=null,approved_at=null where id=$1", [request.params.id]);
        await client.query('commit');
        response.json({ ok: true, itemCount: input.questions.length });
    }
    catch (error) {
        await client.query('rollback');
        next(error);
    }
    finally {
        client.release();
    }
});
app.patch('/api/teacher/questions/:id/key', requireRole('teacher'), async (request, response, next) => {
    try {
        const input = z.object({ correctOption: z.number().int().min(0).max(3), explanation: z.string().trim().optional() }).parse(request.body);
        const question = await db.query(`select q.correct_option,cv.source_name from assessment_questions q
      join assessments a on a.id=q.assessment_id left join content_versions cv on cv.id=a.content_version_id where q.id=$1`, [request.params.id]);
        if (!question.rows[0])
            return response.status(404).json({ message: 'Question not found.' });
        if (question.rows[0].source_name === 'SCISENSE Science 10 official overall instruments' && question.rows[0].correct_option !== input.correctOption) {
            return response.status(409).json({ message: 'The verified official answer key cannot be changed. Correct the versioned source package and import a new version if the source itself is revised.' });
        }
        const locked = await db.query(`select 1 from assessment_questions q join assessment_attempts aa on aa.assessment_id=q.assessment_id where q.id=$1 and aa.official limit 1`, [request.params.id]);
        if (locked.rowCount)
            return response.status(409).json({ message: 'Official attempts exist, so this answer key cannot be changed.' });
        const result = await db.query('update assessment_questions set correct_option=$1,explanation=$2 where id=$3 returning id', [input.correctOption, input.explanation || null, request.params.id]);
        if (!result.rowCount)
            return response.status(404).json({ message: 'Question not found.' });
        response.json({ ok: true });
    }
    catch (error) {
        next(error);
    }
});
app.post('/api/teacher/assessments/:id/publish', requireRole('teacher'), async (request, response, next) => {
    const client = await db.connect();
    try {
        await client.query('begin');
        const record = await client.query('select id,kind,session_id,status,active_for_students from assessments where id=$1 for update', [request.params.id]);
        const assessment = record.rows[0];
        if (!assessment) {
            await client.query('rollback');
            return response.status(404).json({ message: 'Assessment not found.' });
        }
        const readiness = await client.query(`select count(*)::int item_count,count(*) filter(where correct_option is null)::int missing_keys
      from assessment_questions where assessment_id=$1`, [assessment.id]);
        const required = requiredAssessmentItems(assessment.kind);
        if (readiness.rows[0].item_count !== required || readiness.rows[0].missing_keys) {
            await client.query('rollback');
            return response.status(409).json({ message: `Publishing requires exactly ${required} items and a reviewed answer key for every item.` });
        }
        if (assessment.kind === 'session') {
            await client.query("update assessments set status='published',approved_by=$1,approved_at=now() where id=$2", [response.locals.user.sub, assessment.id]);
        }
        else {
            const candidateAttempts = await client.query('select count(*)::int count from assessment_attempts where assessment_id=$1 and official', [assessment.id]);
            if (Number(candidateAttempts.rows[0].count) > 0 && !assessment.active_for_students) {
                await client.query('rollback');
                return response.status(409).json({ message: 'A historical overall-instrument version with official attempts cannot be reactivated.' });
            }
            await client.query('select id from assessments where kind=$1 and session_id is null for update', [assessment.kind]);
            const replaced = await client.query(`select count(aa.id)::int official_attempts from assessments active
        left join assessment_attempts aa on aa.assessment_id=active.id and aa.official
        where active.kind=$1 and active.session_id is null and active.active_for_students`, [assessment.kind]);
            await client.query('update assessments set active_for_students=false where kind=$1 and session_id is null and active_for_students', [assessment.kind]);
            await client.query("update assessments set status='published',active_for_students=true,approved_by=$1,approved_at=now() where id=$2", [response.locals.user.sub, assessment.id]);
            response.locals.replacedOfficialAttempts = Number(replaced.rows[0].official_attempts);
        }
        await client.query('commit');
        response.json({ ok: true, activeForStudents: assessment.kind === 'session' ? undefined : true, preservedHistoricalAttempts: response.locals.replacedOfficialAttempts ?? 0 });
    }
    catch (error) {
        await client.query('rollback');
        next(error);
    }
    finally {
        client.release();
    }
});
app.post('/api/teacher/sessions/:number/publish', requireRole('teacher'), async (request, response, next) => {
    try {
        const sessionNumber = Number(request.params.number);
        if (!Number.isInteger(sessionNumber) || sessionNumber < 1 || sessionNumber > 8)
            return response.status(400).json({ message: 'Invalid session number.' });
        const readiness = await db.query(`select s.id,exists(
      select 1 from assessments a where a.session_id=s.id and a.kind='session' and a.status='published'
    ) as assessment_published from learning_sessions s where s.session_number=$1`, [sessionNumber]);
        const session = readiness.rows[0];
        if (!session)
            return response.status(404).json({ message: 'Session not found.' });
        if (!session.assessment_published)
            return response.status(409).json({ message: 'Publish the reviewed session assessment first.' });
        const modes = ['A', 'B', 'C'];
        const lessons = await Promise.all(modes.map(mode => studentLessonParts(null, mode, session.id)));
        if (!lessons.some(parts => parts.length && parts.every(part => part.available))) {
            return response.status(409).json({ message: 'Prepare all required lesson parts for at least one learning mode before publishing this session.' });
        }
        await db.query("update learning_sessions set status='published' where id=$1", [session.id]);
        response.json({ ok: true });
    }
    catch (error) {
        next(error);
    }
});
if (production) {
    const frontendRoot = path.resolve('dist');
    if (!existsSync(frontendRoot))
        throw new Error('Production frontend build is missing. Run npm run build before npm start.');
    app.use(express.static(frontendRoot, { index: false, maxAge: '1h', setHeaders: (response, filePath) => {
            if (filePath.endsWith('sw.js') || filePath.endsWith('manifest.webmanifest'))
                response.setHeader('Cache-Control', 'no-cache');
            if (filePath.includes(`${path.sep}assets${path.sep}`))
                response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } }));
    app.use((request, response, next) => {
        if (request.method === 'GET' && request.accepts('html') && !request.path.startsWith('/api/') && !request.path.startsWith('/media/'))
            return response.sendFile(path.join(frontendRoot, 'index.html'));
        next();
    });
}
app.use((error, _request, response, _next) => {
    if (response.headersSent)
        return _next(error);
    if (error instanceof z.ZodError)
        return response.status(400).json({ message: error.issues[0]?.message || 'Check the information you entered.' });
    if (typeof error === 'object' && error && 'code' in error && error.code === '22P02')
        return response.status(400).json({ message: 'The request contains an invalid identifier.' });
    console.error(error);
    response.status(500).json({ message: 'The server encountered an error.' });
});
await assertRequiredSchema(db);
app.listen(port, '0.0.0.0', () => console.log(`SCISENSE server listening on 0.0.0.0:${port} (${production ? 'production' : 'development'})`));
