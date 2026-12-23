import type { Profile } from './database'

export interface AssessmentState { id: string; kind: 'pretest' | 'posttest'; status: string; item_count: number; missing_keys: number; completed: boolean; score:number|null;total_items:number|null;percentage:number|null }
interface LearningSession { id: string; session_number: number; title: string; objective: string; status: string }
export interface MissingLessonPart { part_number: number; title: string; reason: string }
type SessionAccessStatus = 'locked' | 'available' | 'content_unavailable'
export interface SessionSummary extends LearningSession { progress_status: 'not_started' | 'in_progress' | 'completed'; unlocked: boolean; accessStatus?: SessionAccessStatus; lockedReason: string | null; contentUnavailableReason: string | null; missingParts?: MissingLessonPart[]; score: number | null; total_items: number | null }
export interface StudentDashboardData { profile: Profile; pretest?: AssessmentState; posttest?: AssessmentState; sessions: SessionSummary[]; completedSessions: number; completionPercentage: number }
export interface LessonPart { id: string; part_number: number; title: string; body: string | null; completed_at: string | null; available: boolean; unavailableReason?: string | null; media_asset_id: string | null; storage_path: string | null; mime_type: string | null; caption_path: string | null }
export interface VocabularyTerm { id: string; term: string; simple_meaning: string; example: string | null; bisaya: string | null; tagalog: string | null }
export interface StoryCheck { id: string; position: number; prompt: string; response_text: string | null }
export interface SessionData { session: LearningSession; sessionCompleted: boolean; mode: 'A' | 'B' | 'C'; parts: LessonPart[]; vocabulary: VocabularyTerm[]; storyChecks: StoryCheck[]; assessment: { id: string; status: string; item_count: number; missing_keys: number } | null; contentUnavailableReason: string | null; missingParts?: MissingLessonPart[] }
