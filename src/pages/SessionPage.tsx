import { useEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import {
  ArrowLeft, ArrowRight, BookOpen, Check, CheckCircle2, ChevronLeft, ChevronRight,
  Headphones, Languages, Lightbulb, LoaderCircle, LockKeyhole, MessageCircleQuestion,
  PlayCircle, RefreshCw, RotateCcw, Volume2, Video, X
} from 'lucide-react'
import { DashboardShell } from '../components/DashboardShell'
import { request } from '../lib/api'
import { isUuid } from '../lib/identifiers'
import type { LessonPart, SessionData, VocabularyTerm } from '../types/study'

export function SessionPage() {
  const { number } = useParams()
  return <StudentSession key={number} number={number}/>
}

function StudentSession({ number }: { number?: string }) {
  const [data, setData] = useState<SessionData | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [partIndex, setPartIndex] = useState(0)
  const [selectedTerm, setSelectedTerm] = useState<VocabularyTerm | null>(null)
  const [responses, setResponses] = useState<Record<string, string>>({})
  const [busyPart, setBusyPart] = useState('')
  const savingPart = useRef(false)
  const [busyCheck, setBusyCheck] = useState('')
  const [refreshCount, setRefreshCount] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const articleRef = useRef<HTMLElement>(null)
  const refreshContent = () => setRefreshCount(count => count + 1)

  const applyData = (result: SessionData) => {
    setData(result)
    setPartIndex(index => Math.min(index, Math.max(0, result.parts.length - 1)))
    setResponses(Object.fromEntries(result.storyChecks.map(check => [check.id, check.response_text ?? ''])))
  }
  const load = () => request<SessionData>(`/student/sessions/${number}`).then(applyData)

  useEffect(() => {
    const controller = new AbortController()
    setRefreshing(true)
    request<SessionData>(`/student/sessions/${number}`, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      applyData(result)
      setError('')
    }).catch(error => {
      if (controller.signal.aborted) return
      setData(null)
      setError(error.message)
    }).finally(() => {
      if (!controller.signal.aborted) setRefreshing(false)
    })
    return () => controller.abort()
  }, [number, refreshCount])

  useEffect(() => {
    if (data) articleRef.current?.focus({ preventScroll: true })
  }, [partIndex, data])

  const part = data?.parts[partIndex]
  const completedParts = data?.parts.filter(item => item.completed_at).length ?? 0
  const checksComplete = data?.storyChecks.every(check => Boolean(check.response_text?.trim())) ?? true
  const lessonComplete = Boolean(data?.parts.length && !data.contentUnavailableReason && completedParts === data.parts.length && checksComplete)
  const completionPercent = data?.parts.length ? completedParts / data.parts.length * 100 : 0

  const completePart = async (item: LessonPart, playbackSeconds = 0) => {
    if (savingPart.current || (data?.mode !== 'A' && (item.completed_at || data?.sessionCompleted))) return
    savingPart.current = true
    setBusyPart(item.id)
    setError('')
    try {
      await request(`/student/parts/${item.id}/complete`, { method: 'POST', body: JSON.stringify({ playbackSeconds }) })
      await load()
      setNotice(`Part ${item.part_number} saved as complete.`)
      if (data?.mode === 'A' && partIndex < data.parts.length - 1) setPartIndex(partIndex + 1)
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not save lesson progress.')
    } finally {
      savingPart.current = false
      setBusyPart('')
    }
  }

  const saveCheck = async (id: string) => {
    setBusyCheck(id)
    setError('')
    try {
      await request(`/student/story-checks/${id}`, { method: 'POST', body: JSON.stringify({ response: responses[id] }) })
      await load()
      setNotice('Your response was saved.')
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not save your response.')
    } finally {
      setBusyCheck('')
    }
  }

  if (error && !data) return <DashboardShell label="SCISENSE"><div className="page-enter"><BackToDashboard/><div role="alert" className="student-card border-amber-100 bg-amber-50 p-5 text-amber-900">{error}</div><button type="button" className="secondary mt-4 w-auto" disabled={refreshing} onClick={refreshContent}>Retry session</button></div></DashboardShell>
  if (!data) return <DashboardShell label="SCISENSE"><SessionSkeleton/></DashboardShell>

  const ModeIcon = data.mode === 'A' ? BookOpen : data.mode === 'B' ? Headphones : Video
  const modeName = data.mode === 'A' ? 'Read & Explore' : data.mode === 'B' ? 'Listen & Learn' : 'Watch & Learn'

  return <DashboardShell label={`Mode ${data.mode} · ${modeName}`}>
    <div className="page-enter">
      <BackToDashboard/>
      <header className="science-grid relative overflow-hidden rounded-[2rem] bg-gradient-to-br from-navy via-[#173f5f] to-teal-800 p-6 text-white shadow-xl shadow-navy/10 sm:p-8">
        <div className="absolute -right-16 -top-20 h-64 w-64 rounded-full bg-sky/15 blur-2xl"/>
        <div className="relative">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-extrabold uppercase tracking-[.15em] text-cyan-50"><ModeIcon size={16}/>Mode {data.mode} · {modeName}</span>
            <span className="text-sm font-bold text-cyan-100">{completedParts} of {data.parts.length} parts complete</span>
          </div>
          <h1 className="mt-5 max-w-4xl text-3xl leading-tight sm:text-4xl">Session {data.session.session_number}: {data.session.title}</h1>
          <p className="mt-3 max-w-3xl text-sm leading-6 text-cyan-50/90 sm:text-base">{data.session.objective}</p>
          <div className="mt-6">
            <div className="mb-2 flex justify-between text-xs font-bold text-cyan-100"><span>Lesson progress</span><span>{Math.round(completionPercent)}%</span></div>
            <div className="h-2.5 overflow-hidden rounded-full bg-white/15"><div className="h-full rounded-full bg-gradient-to-r from-sun to-amber-300 transition-[width] duration-700" style={{ width: `${completionPercent}%` }}/></div>
          </div>
        </div>
      </header>

      {error && <div role="alert" className="mt-5 rounded-2xl border border-red-100 bg-red-50 p-4 text-sm font-semibold text-red-800">{error}</div>}
      {notice && <div role="status" className="mt-5 flex items-center gap-2 rounded-2xl border border-emerald-100 bg-emerald-50 p-4 text-sm font-bold text-emerald-800"><CheckCircle2 size={18}/>{notice}</div>}
      {data.contentUnavailableReason && <section aria-labelledby="unavailable-heading" className="mt-5 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-900">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="unavailable-heading" className="flex items-center gap-2 font-sans text-base font-bold"><LockKeyhole size={19}/>Content unavailable</h2>
            <p className="mt-1">{data.contentUnavailableReason}</p>
          </div>
          <button type="button" className="secondary w-auto" disabled={refreshing} onClick={refreshContent}><RefreshCw size={16} className={refreshing ? 'animate-spin' : ''}/>Refresh content</button>
        </div>
        {Boolean(data.missingParts?.length) && <ul className="mt-3 list-disc space-y-1 pl-5">
          {data.missingParts?.map(item => <li key={item.part_number}>Part {item.part_number} · {item.title} — {item.reason}</li>)}
        </ul>}
      </section>}

      {part && <PartStepper parts={data.parts} activeIndex={partIndex} onSelect={setPartIndex} disabled={Boolean(busyPart)}/>}

      {part && <div className="mt-6 grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_19rem]">
        <article ref={articleRef} tabIndex={-1} key={part.id} className="student-card page-enter scroll-mt-28 overflow-hidden p-5 outline-none sm:p-8 lg:p-10">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="eyebrow">Part {part.part_number} of {data.parts.length}</p>
            {part.completed_at && <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-3 py-1 text-xs font-extrabold text-emerald-700"><CheckCircle2 size={14}/>Completed</span>}
          </div>
          <h2 className="mt-3 text-2xl leading-tight text-navy sm:text-3xl">{part.title}</h2>

          {!part.available && <p className="mt-7 rounded-2xl bg-amber-50 p-4 text-sm font-bold text-amber-900">{part.unavailableReason ?? 'Content is unavailable for this part.'}</p>}
          {part.available && data.mode === 'A' && part.body && <div className="mt-7 text-[1.05rem] leading-8 text-slate-700 sm:text-[1.1rem] sm:leading-9"><InteractiveText text={part.body} terms={data.vocabulary} onSelect={setSelectedTerm}/></div>}
          {part.available && data.mode !== 'A' && <MediaLesson key={`${part.storage_path}:${part.caption_path}`} part={part} mode={data.mode} reviewing={Boolean(part.completed_at || data.sessionCompleted)} saving={busyPart === part.id} onComplete={completePart}/>}

          <div className="mt-9 border-t border-slate-100 pt-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <button disabled={Boolean(busyPart) || partIndex === 0} onClick={() => setPartIndex(partIndex - 1)} className="secondary order-2 sm:order-1"><ChevronLeft size={19}/>Previous</button>
              {data.mode === 'A' && part.available && <button disabled={busyPart === part.id} onClick={() => void completePart(part)} className="primary order-1 sm:order-2 sm:w-auto sm:min-w-52">{busyPart === part.id ? <LoaderCircle className="animate-spin" size={19}/> : part.completed_at ? <Check size={19}/> : <CheckCircle2 size={19}/>} {part.completed_at ? 'Save and continue' : 'Mark part complete'}</button>}
              <button disabled={Boolean(busyPart) || partIndex === data.parts.length - 1} onClick={() => setPartIndex(partIndex + 1)} className="secondary order-3">Next<ChevronRight size={19}/></button>
            </div>
          </div>
        </article>

        <aside className="space-y-4 lg:sticky lg:top-24">
          <section className="student-card p-5">
            <div className="flex items-center gap-2"><BookOpen className="text-science" size={19}/><h2 className="font-sans text-base font-extrabold text-navy">Lesson parts</h2></div>
            <div className="mt-4 space-y-2">{data.parts.map((item, index) => <button key={item.id} disabled={Boolean(busyPart)} onClick={() => setPartIndex(index)} aria-current={index === partIndex ? 'step' : undefined} className={`flex min-h-12 w-full items-center gap-3 rounded-2xl p-2.5 text-left text-sm font-bold transition disabled:opacity-50 ${index === partIndex ? 'bg-teal-50 text-science ring-1 ring-teal-100' : 'text-slate-600 hover:bg-slate-50'}`}>
              <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-xl text-xs ${item.completed_at ? 'bg-emerald-100 text-emerald-700' : index === partIndex ? 'bg-science text-white' : 'bg-slate-100 text-slate-500'}`}>{item.completed_at ? <Check size={16} strokeWidth={3}/> : item.part_number}</span>
              <span className="line-clamp-2">{item.title}</span>
            </button>)}</div>
          </section>
          <section className="student-card p-5">
            <div className="flex items-center gap-2"><Languages className="text-purple" size={19}/><h2 className="font-sans text-base font-extrabold text-navy">Science vocabulary</h2></div>
            <p className="mt-2 text-xs leading-5 text-slate-500">{data.mode === 'A' ? 'Tap a highlighted word in the story or choose one below.' : 'Choose a word to see its meaning.'}</p>
            <div className="mt-4 flex flex-wrap gap-2">{data.vocabulary.map(term => <button key={term.id} onClick={() => setSelectedTerm(term)} className="min-h-9 rounded-full border border-violet-100 bg-violet-50 px-3 py-1.5 text-sm font-bold text-violet-700 transition hover:-translate-y-0.5 hover:bg-violet-100">{term.term}</button>)}</div>
          </section>
        </aside>
      </div>}

      {part && data.mode === 'A' && <StoryChecks checks={data.storyChecks} responses={responses} setResponses={setResponses} saveCheck={saveCheck} busyCheck={busyCheck}/>}
      <AssessmentUnlock data={data} lessonComplete={lessonComplete}/>
      {selectedTerm && <VocabularyDialog term={selectedTerm} onClose={() => setSelectedTerm(null)}/>}
    </div>
  </DashboardShell>
}

function BackToDashboard() {
  return <Link to="/student" className="mb-5 inline-flex min-h-11 items-center gap-2 rounded-xl px-2 text-sm font-extrabold text-science transition hover:bg-teal-50"><ArrowLeft size={18}/>Back to dashboard</Link>
}

function PartStepper({ parts, activeIndex, onSelect, disabled }: { parts: LessonPart[]; activeIndex: number; onSelect: (index: number) => void; disabled: boolean }) {
  return <nav className="mt-6 overflow-x-auto pb-2" aria-label="Lesson part progress"><ol className="flex min-w-max items-center gap-2">
    {parts.map((part, index) => <li key={part.id} className="flex items-center gap-2">
      <button disabled={disabled} onClick={() => onSelect(index)} aria-current={index === activeIndex ? 'step' : undefined} aria-label={`Part ${part.part_number}: ${part.title}${part.completed_at ? ' (completed)' : ''}`} className={`grid h-11 w-11 place-items-center rounded-full text-sm font-extrabold transition disabled:opacity-50 ${index === activeIndex ? 'bg-science text-white shadow-lg shadow-teal-700/20' : part.completed_at ? 'bg-emerald-100 text-emerald-700' : 'border border-slate-200 bg-white text-slate-500'}`}>{part.completed_at ? <Check size={17} strokeWidth={3}/> : part.part_number}</button>
      {index < parts.length - 1 && <span className={`h-0.5 w-5 rounded-full ${part.completed_at ? 'bg-emerald-300' : 'bg-slate-200'}`}/>}
    </li>)}
  </ol></nav>
}

function InteractiveText({ text, terms, onSelect }: { text: string; terms: VocabularyTerm[]; onSelect: (term: VocabularyTerm) => void }) {
  const pattern = useMemo(() => new RegExp(`(${terms.map(term => term.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length).join('|')})`, 'gi'), [terms])
  return <div className="space-y-5">{text.split(/\n\n/).map((paragraph, index) => <p key={index}>{terms.length ? paragraph.split(pattern).map((piece, pieceIndex) => {
    const term = terms.find(item => item.term.toLowerCase() === piece.toLowerCase())
    return term ? <button key={pieceIndex} onClick={() => onSelect(term)} className="mx-0.5 inline rounded-md bg-amber-100 px-1.5 py-0.5 font-extrabold text-amber-900 underline decoration-amber-500 decoration-dotted underline-offset-4 transition hover:bg-amber-200">{piece}</button> : piece
  }) : paragraph}</p>)}</div>
}

function StoryChecks({ checks, responses, setResponses, saveCheck, busyCheck }: {
  checks: SessionData['storyChecks']
  responses: Record<string, string>
  setResponses: (responses: Record<string, string>) => void
  saveCheck: (id: string) => Promise<void>
  busyCheck: string
}) {
  const saved = checks.filter(check => check.response_text?.trim()).length
  return <section className="student-card mt-7 overflow-hidden p-5 sm:p-8" aria-labelledby="story-checks-heading">
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div><p className="eyebrow">Pause and think</p><h2 id="story-checks-heading" className="mt-1 text-2xl text-navy">Story comprehension checks</h2><p className="mt-2 max-w-3xl text-sm leading-6 text-slate-600">Write a short response using what you read. These checks are saved separately and do not change your official assessment score.</p></div>
      <span className="shrink-0 rounded-full bg-sky-50 px-3 py-1.5 text-xs font-extrabold text-sky-700">{saved}/{checks.length} saved</span>
    </div>
    <div className="mt-6 grid gap-5 lg:grid-cols-2">{checks.map(check => <div key={check.id} className="rounded-2xl border border-slate-100 bg-slate-50/70 p-4 sm:p-5">
      <label className="flex items-start gap-3 font-bold leading-6 text-navy" htmlFor={check.id}><span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-sky-100 text-sm text-sky-700">{check.position}</span><span>{check.prompt}</span></label>
      <textarea id={check.id} className="field mt-4 min-h-28 resize-y" value={responses[check.id] ?? ''} onChange={event => setResponses({ ...responses, [check.id]: event.target.value })} placeholder="Write your answer here…"/>
      <div className="mt-3 flex items-center justify-between gap-3">
        {check.response_text?.trim() ? <span className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-700"><CheckCircle2 size={15}/>Saved</span> : <span className="text-xs text-slate-400">Save before continuing</span>}
        <button disabled={!responses[check.id]?.trim() || busyCheck === check.id} onClick={() => void saveCheck(check.id)} className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-science px-4 py-2 text-sm font-extrabold text-white transition hover:bg-teal-700 disabled:opacity-40">{busyCheck === check.id ? <LoaderCircle className="animate-spin" size={16}/> : <Check size={16}/>}Save response</button>
      </div>
    </div>)}</div>
  </section>
}

function AssessmentUnlock({ data, lessonComplete }: { data: SessionData; lessonComplete: boolean }) {
  if (data.sessionCompleted && data.mode !== 'A') return <section className="mt-7 rounded-[1.75rem] border border-emerald-100 bg-emerald-50 p-6 sm:p-8">
    <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
      <span className="grid h-14 w-14 shrink-0 place-items-center rounded-2xl bg-emerald-100 text-emerald-700"><CheckCircle2 size={27}/></span>
      <div className="min-w-0 flex-1"><h2 className="text-2xl text-navy">Session assessment completed</h2><p className="mt-2 text-sm leading-6 text-slate-600">Your official result is saved. You can review the lesson as often as you like.</p></div>
      <Link to="/progress" className="secondary shrink-0">View results<ArrowRight size={18}/></Link>
    </div>
  </section>
  const ready = lessonComplete && data.assessment?.status === 'published' && data.assessment.item_count === 5 && data.assessment.missing_keys === 0 && isUuid(data.assessment.id)
  const message = data.contentUnavailableReason
    ? 'The assessment will unlock after the required lesson content is available and complete.'
    : data.assessment?.missing_keys
      ? 'Your teacher is still reviewing the official answer key.'
      : !lessonComplete
        ? `Complete every lesson part${data.mode === 'A' ? ' and save every story check' : ''} first.`
        : data.assessment?.status !== 'published'
          ? 'Your teacher has not published this assessment yet.'
          : 'The assessment is not available yet.'
  return <section className={`mt-7 overflow-hidden rounded-[1.75rem] border p-6 sm:p-8 ${ready ? 'border-teal-100 bg-gradient-to-r from-teal-50 to-sky-50' : 'border-slate-200 bg-white'}`}>
    <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
      <span className={`grid h-14 w-14 shrink-0 place-items-center rounded-2xl ${ready ? 'bg-science text-white' : 'bg-slate-100 text-slate-400'}`}>{ready ? <PlayCircle size={27}/> : <LockKeyhole size={24}/>}</span>
      <div className="min-w-0 flex-1"><p className="eyebrow">After the lesson</p><h2 className="mt-1 text-2xl text-navy">Session assessment</h2><p className="mt-2 text-sm leading-6 text-slate-600">{ready ? 'Your learning requirements are complete. The same standardized five questions are used for every learning mode.' : message}</p></div>
      {ready && <Link to={`/assessment/${data.assessment!.id}`} className="inline-flex min-h-12 shrink-0 items-center justify-center gap-2 rounded-2xl bg-science px-5 py-3 font-extrabold text-white shadow-lg shadow-teal-700/15 transition hover:-translate-y-0.5 hover:bg-teal-700">Start assessment<ArrowRight size={18}/></Link>}
    </div>
  </section>
}

function VocabularyDialog({ term, onClose }: { term: VocabularyTerm; onClose: () => void }) {
  useEffect(() => {
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [onClose])

  const speak = () => {
    speechSynthesis.cancel()
    speechSynthesis.speak(new SpeechSynthesisUtterance(term.term))
  }

  return <div className="fixed inset-0 z-50 grid place-items-end bg-navy/65 p-0 backdrop-blur-sm sm:place-items-center sm:p-5" role="dialog" aria-modal="true" aria-labelledby="vocab-title" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="pop-in max-h-[92vh] w-full max-w-xl overflow-auto rounded-t-[2rem] bg-white shadow-2xl sm:rounded-[2rem]">
      <div className="relative overflow-hidden bg-gradient-to-br from-violet-600 to-purple p-6 text-white sm:p-8">
        <div className="absolute -right-12 -top-12 h-40 w-40 rounded-full border-[28px] border-white/10"/>
        <button onClick={onClose} className="icon-button absolute right-4 top-4 text-white hover:bg-white/10" aria-label="Close vocabulary explanation"><X size={21}/></button>
        <p className="text-xs font-extrabold uppercase tracking-[.18em] text-violet-100">Science vocabulary</p>
        <h2 id="vocab-title" className="mt-2 text-4xl">{term.term}</h2>
        <button onClick={speak} className="mt-4 inline-flex min-h-10 items-center gap-2 rounded-xl bg-white/15 px-4 py-2 text-sm font-extrabold transition hover:bg-white/25"><Volume2 size={17}/>Hear pronunciation</button>
      </div>
      <div className="space-y-4 p-5 sm:p-8">
        <MeaningCard icon={Lightbulb} label="Simple meaning" value={term.simple_meaning} tone="amber"/>
        {term.example && <MeaningCard icon={MessageCircleQuestion} label="Example" value={term.example} tone="sky"/>}
        <MeaningCard icon={Languages} label="Bisaya / Cebuano" value={term.bisaya || 'Translation not supplied in the source.'} tone="teal"/>
        <MeaningCard icon={Languages} label="Filipino / Tagalog" value={term.tagalog || 'Translation not supplied in the source.'} tone="purple"/>
        <button onClick={onClose} className="primary mt-2">Close and continue reading</button>
      </div>
    </div>
  </div>
}

function MeaningCard({ icon: Icon, label, value, tone }: { icon: typeof Lightbulb; label: string; value: string; tone: 'amber' | 'sky' | 'teal' | 'purple' }) {
  const styles = { amber: 'bg-amber-50 text-amber-800', sky: 'bg-sky-50 text-sky-800', teal: 'bg-teal-50 text-teal-800', purple: 'bg-violet-50 text-violet-800' }
  return <div className={`rounded-2xl p-4 ${styles[tone]}`}><div className="flex items-center gap-2 text-xs font-extrabold uppercase tracking-[.12em]"><Icon size={17}/>{label}</div><p className="mt-2 leading-7">{value}</p></div>
}

function MediaLesson({ part, mode, reviewing, saving, onComplete }: {
  part: LessonPart; mode: 'B' | 'C'; reviewing: boolean; saving: boolean;
  onComplete: (part: LessonPart, seconds?: number) => Promise<void>
}) {
  const [speed, setSpeed] = useState(1)
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  const [captionFailed, setCaptionFailed] = useState(false)
  const [playError, setPlayError] = useState('')
  const [finished, setFinished] = useState(false)
  const media = useRef<HTMLMediaElement | null>(null)
  const isAudio = mode === 'B'
  const name = isAudio ? 'audio' : 'video'

  const changeSpeed = (value: number) => {
    setSpeed(value)
    if (media.current) media.current.playbackRate = value
  }
  const replay = async () => {
    const player = media.current
    if (!player) return
    setPlayError('')
    try {
      player.currentTime = 0
      await player.play()
    } catch {
      setPlayError(`Could not restart the ${name}. Try the player’s Play control or reload the session.`)
    }
  }
  const endPlayback = (event: SyntheticEvent<HTMLMediaElement>) => {
    setFinished(true)
    if (!reviewing && !saving) void onComplete(part, event.currentTarget.currentTime)
  }
  const playerProps = {
    ref: (element: HTMLMediaElement | null) => { media.current = element },
    controls: true,
    preload: 'metadata' as const,
    src: `/media/${encodeURIComponent(part.storage_path!)}`,
    'aria-label': `${part.title} ${name} lesson`,
    onLoadedMetadata: () => { setReady(true); setFailed(false) },
    onError: () => setFailed(true),
    onPlay: () => { setFinished(false); setPlayError('') },
    onEnded: endPlayback
  }

  return <div className={`mt-7 ${isAudio ? 'rounded-2xl bg-slate-50 p-4 sm:p-6' : ''}`}>
    {isAudio ? <audio {...playerProps} className="w-full"/> : <video {...playerProps} playsInline className="aspect-video w-full rounded-2xl bg-black shadow-lg">
      {part.caption_path && <track kind="captions" src={`/media/${encodeURIComponent(part.caption_path)}`} srcLang="en" label="English" default onLoad={() => setCaptionFailed(false)} onError={event => { event.stopPropagation(); setCaptionFailed(true) }}/>}
    </video>}
    {failed && <p role="alert" className="mt-3 text-sm text-amber-900">This {name} could not be played. Reload the session or let your teacher know.</p>}
    {!isAudio && (!part.caption_path || captionFailed) && <p role="alert" className="mt-3 text-sm text-amber-900">WebVTT captions are missing or could not load. Let your teacher know.</p>}
    {playError && <p role="alert" className="mt-3 text-sm text-amber-900">{playError}</p>}
    <div className="mt-4 flex flex-wrap gap-3">
      <button type="button" disabled={!ready || failed} onClick={() => void replay()} className="primary w-full sm:w-auto"><RotateCcw size={19}/>Replay</button>
      {isAudio && <button type="button" disabled={!ready || failed} onClick={() => { if (media.current) media.current.currentTime = Math.max(0, media.current.currentTime - 10) }} className="secondary w-full sm:w-auto"><RotateCcw size={18}/>Rewind 10s</button>}
    </div>
    {saving && <p role="status" className="mt-3 text-sm font-bold text-slate-600">Saving lesson progress…</p>}
    {finished && reviewing && <p role="status" className="mt-3 text-sm font-bold text-emerald-700">Playback finished. Replay this part anytime.</p>}
    {isAudio && <label className="mt-4 block text-sm font-extrabold text-slate-600">Playback speed <select className="ml-2 min-h-11 rounded-xl border border-slate-200 bg-white p-2" value={speed} onChange={event => changeSpeed(Number(event.target.value))}><option value="0.75">0.75×</option><option value="1">1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option></select></label>}
  </div>
}

function SessionSkeleton() {
  return <div className="animate-pulse space-y-6" aria-label="Loading session"><div className="h-10 w-40 rounded-xl bg-slate-200"/><div className="h-64 rounded-[2rem] bg-slate-200"/><div className="grid gap-6 lg:grid-cols-[1fr_19rem]"><div className="h-[34rem] rounded-3xl bg-white"/><div className="h-80 rounded-3xl bg-white"/></div></div>
}
