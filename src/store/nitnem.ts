import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { getActivePersonalStorage, getPersonalStorage, hasPersonalStorageRecovery, withoutPersonalStorageWrites } from '../utils/ownerStorage'
import { registerPersonalStore } from '../utils/ownerStore'
import { BANIS, READ_EXACT_BANIS, type Bani } from '../data/banis'
import { BANI_SCRIPT_NAMES } from '../content/baniScriptNames'
import { toLocalDayStamp } from '../utils/localDates'
import { buildStudyRouteSearchParams, resolveStudyRouteSgLength } from '../utils/baniRouteResolver'
import { queueActivityEvent, useActivityEventsStore } from './activityEvents'
import { getNitnemCompletedIds, getNitnemCompletionForDay, normalizeWeeklyDayGoal, useNitnemHistoryStore } from './nitnemHistory'
import { getExactReadingKey } from './readingPlaces'
import { releaseRebuildableScriptureCache } from './scriptureCache'

export type NitnemGroup = 'Morning' | 'Evening' | 'Night' | 'Additional'
export const NITNEM_CATEGORY_ORDER = ['daily', 'compositions', 'short', 'vaars', 'raag', 'savaiye', 'dasam'] as const
export type NitnemCategory = typeof NITNEM_CATEGORY_ORDER[number]

const NITNEM_CATEGORY_LABELS: Record<NitnemCategory, string> = {
  daily: 'Daily prayers', compositions: 'Longer compositions', short: 'Short banis & saloks',
  vaars: 'Vaars', raag: 'Raag selections', savaiye: 'Savaiye', dasam: 'Dasam selections',
}

function getNitnemCategory(bani: Bani): NitnemCategory {
  if (bani.category === 'Daily Prayers') return 'daily'
  if (bani.source === 'D') return 'dasam'
  if (bani.category === 'Vars') return 'vaars'
  if (bani.category === 'Raag Sections') return 'raag'
  if (bani.category === 'Swaiye') return 'savaiye'
  if (bani.category === 'Long Compositions') return 'compositions'
  return 'short'
}

const NITNEM_SEARCH_ALIASES: Record<string, string> = {
  'vaar-sri-bhagauti-ji-ki': 'Chandi Di Vaar Chandi Di Var Bhagauti Bhagoti',
  'onkar': 'Dakhni Onkar Dakhani Oankar Dakhan Oankar',
  'sidh-gosht': 'Sidh Gosht Sidh Goshti Sidh Gost',
  'dukh-bhanjani': 'Dukh Bhanjan Dukh Bhanjani Sahib',
  'shabad-hazare': 'Shabad Hazare Shabad Hazaare',
  'sastra-naam-mala': 'Shastar Naam Mala Shastra Nam Mala',
}

function getNitnemSearchTerms(bani: Bani, baniDbId = bani.baniDbId): string {
  return [bani.name, bani.variantLabel, NITNEM_SEARCH_ALIASES[bani.id],
    baniDbId ? BANI_SCRIPT_NAMES[baniDbId]?.hindi : '',
  ].filter(Boolean).join(' ')
}

export interface NitnemRouteOption {
  id: string
  baseBaniId: string
  name: string
  gurmukhiTitle: string
  romanizedTitle: string
  source: 'G' | 'D'
  startAng: number
  endAng: number
  group: NitnemGroup
  baniDbId?: number
  variant: 'standard' | 'adjustable' | 'exact-variant'
  variantLabel?: string
  supportsLengthAdjustment: boolean
  detail: string
  category?: NitnemCategory
  searchTerms?: string
}

type NitnemBaseBaniId =
  | 'japji-sahib'
  | 'jaap-sahib'
  | 'tav-prasad-savaiye'
  | 'chaupai-sahib'
  | 'anand-sahib'
  | 'rehras-sahib'
  | 'salok-mahalla-9'
  | 'sukhmani-sahib'
  | 'asa-di-var'
  | 'aarti'
  | 'laavan'
  | 'kirtan-sohila'

const NITNEM_META_BY_BANI_ID: Record<NitnemBaseBaniId, {
  group: NitnemGroup
  gurmukhiTitle: string
  romanizedTitle: string
  supportsLengthAdjustment: boolean
}> = {
  'japji-sahib': {
    group: 'Morning',
    gurmukhiTitle: 'ਜਪੁਜੀ ਸਾਹਿਬ',
    romanizedTitle: 'Japji Sahib',
    supportsLengthAdjustment: false,
  },
  'jaap-sahib': {
    group: 'Morning',
    gurmukhiTitle: 'ਜਾਪੁ ਸਾਹਿਬ',
    romanizedTitle: 'Jaap Sahib',
    supportsLengthAdjustment: false,
  },
  'tav-prasad-savaiye': {
    group: 'Morning',
    gurmukhiTitle: 'ਤ੍ਵ ਪ੍ਰਸਾਦਿ ਸਵੱਯੇ ਸ੍ਰਾਵਗ ਸੁੱਧ',
    romanizedTitle: 'Tav Prasad Savaiye',
    supportsLengthAdjustment: false,
  },
  'chaupai-sahib': {
    group: 'Morning',
    gurmukhiTitle: 'ਬੇਨਤੀ ਚੌਪਈ ਸਾਹਿਬ',
    romanizedTitle: 'Benati Chaupai Sahib',
    supportsLengthAdjustment: true,
  },
  'anand-sahib': {
    group: 'Morning',
    gurmukhiTitle: 'ਅਨੰਦੁ ਸਾਹਿਬ',
    romanizedTitle: 'Anand Sahib',
    supportsLengthAdjustment: false,
  },
  'rehras-sahib': {
    group: 'Evening',
    gurmukhiTitle: 'ਰਹਰਾਸਿ ਸਾਹਿਬ',
    romanizedTitle: 'Rehras Sahib',
    supportsLengthAdjustment: true,
  },
  'salok-mahalla-9': {
    group: 'Additional',
    gurmukhiTitle: 'ਸਲੋਕ ਮਹਲਾ ੯',
    romanizedTitle: 'Salok Mahalla 9',
    supportsLengthAdjustment: false,
  },
  'sukhmani-sahib': {
    group: 'Additional',
    gurmukhiTitle: 'ਸੁਖਮਨੀ ਸਾਹਿਬ',
    romanizedTitle: 'Sukhmani Sahib',
    supportsLengthAdjustment: false,
  },
  'asa-di-var': {
    group: 'Additional',
    gurmukhiTitle: 'ਆਸਾ ਦੀ ਵਾਰ',
    romanizedTitle: 'Asa Di Var',
    supportsLengthAdjustment: false,
  },
  aarti: {
    group: 'Additional',
    gurmukhiTitle: 'ਆਰਤੀ',
    romanizedTitle: 'Aarti',
    supportsLengthAdjustment: true,
  },
  laavan: {
    group: 'Additional',
    gurmukhiTitle: 'ਲਾਵਾਂ',
    romanizedTitle: 'Laavan',
    supportsLengthAdjustment: false,
  },
  'kirtan-sohila': {
    group: 'Night',
    gurmukhiTitle: 'ਸੋਹਿਲਾ ਸਾਹਿਬ',
    romanizedTitle: 'Kirtan Sohila',
    supportsLengthAdjustment: true,
  },
}

export const NITNEM_GROUP_ORDER: Record<NitnemRouteOption['group'], number> = {
  Morning: 0,
  Evening: 1,
  Night: 2,
  Additional: 3,
}

function createNitnemOption({
  id,
  baseBaniId,
  name,
  gurmukhiTitle,
  baniDbId,
  variant,
  variantLabel,
  detail,
  startAng,
  endAng,
}: {
  id: string
  baseBaniId: NitnemBaseBaniId
  name: string
  gurmukhiTitle?: string
  baniDbId?: number
  variant: NitnemRouteOption['variant']
  variantLabel?: string
  detail: string
  startAng?: number
  endAng?: number
}): NitnemRouteOption {
  const bani = BANIS.find(entry => entry.id === baseBaniId)
  const meta = NITNEM_META_BY_BANI_ID[baseBaniId]
  if (!bani || (bani.source !== 'G' && bani.source !== 'D') || !meta) {
    throw new Error(`Missing canonical Nitnem bani metadata for ${baseBaniId}`)
  }

  const romanizedTitle = variantLabel
    ? `${meta.romanizedTitle} · ${variantLabel}`
    : meta.romanizedTitle

  return {
    id,
    baseBaniId,
    name,
    gurmukhiTitle: gurmukhiTitle ?? meta.gurmukhiTitle,
    romanizedTitle,
    source: bani.source,
    startAng: startAng ?? bani.startAng,
    endAng: endAng ?? bani.endAng,
    group: meta.group,
    baniDbId,
    variant,
    variantLabel,
    supportsLengthAdjustment: meta.supportsLengthAdjustment,
    detail,
    category: getNitnemCategory(bani),
    searchTerms: getNitnemSearchTerms(bani, baniDbId),
  }
}

const CORE_NITNEM_ROUTE_OPTIONS: NitnemRouteOption[] = [
  createNitnemOption({
    id: 'japji-sahib',
    baseBaniId: 'japji-sahib',
    name: 'Japji Sahib',
    baniDbId: 2,
    variant: 'standard',
    detail: 'Core morning bani.',
  }),
  createNitnemOption({
    id: 'jaap-sahib',
    baseBaniId: 'jaap-sahib',
    name: 'Jaap Sahib',
    baniDbId: 4,
    variant: 'standard',
    detail: 'Core morning bani.',
  }),
  createNitnemOption({
    id: 'tav-prasad-savaiye',
    baseBaniId: 'tav-prasad-savaiye',
    name: 'Tav Prasad Savaiye',
    baniDbId: 6,
    variant: 'standard',
    variantLabel: 'Sraavag Suddh',
    detail: 'Morning savaiye selection.',
  }),
  createNitnemOption({
    id: 'tav-prasad-savaiye-dheenan-ki',
    baseBaniId: 'tav-prasad-savaiye',
    name: 'Tav Prasad Savaiye (Dheenan Ki)',
    gurmukhiTitle: 'ਤ੍ਵ ਪ੍ਰਸਾਦਿ ਸਵੱਯੇ (ਦੀਨਨ ਕੀ)',
    baniDbId: 7,
    variant: 'exact-variant',
    variantLabel: 'Dheenan Ki',
    detail: 'Alternate morning savaiye route.',
    startAng: 11,
    endAng: 37,
  }),
  createNitnemOption({
    id: 'chaupai-sahib',
    baseBaniId: 'chaupai-sahib',
    name: 'Benati Chaupai Sahib',
    baniDbId: 9,
    variant: 'adjustable',
    detail: 'Length options appear inside the reader.',
  }),
  createNitnemOption({
    id: 'anand-sahib',
    baseBaniId: 'anand-sahib',
    name: 'Anand Sahib',
    baniDbId: 10,
    variant: 'standard',
    detail: 'Core Anand Sahib selection.',
  }),
  createNitnemOption({
    id: 'rehras-sahib',
    baseBaniId: 'rehras-sahib',
    name: 'Rehras Sahib',
    baniDbId: 21,
    variant: 'adjustable',
    detail: 'Length options appear inside the reader.',
  }),
  createNitnemOption({
    id: 'salok-mahalla-9',
    baseBaniId: 'salok-mahalla-9',
    name: 'Salok Mahalla 9',
    baniDbId: 30,
    variant: 'standard',
    detail: 'Closing saloks for reflection.',
  }),
  createNitnemOption({
    id: 'sukhmani-sahib',
    baseBaniId: 'sukhmani-sahib',
    name: 'Sukhmani Sahib',
    baniDbId: 31,
    variant: 'standard',
    detail: 'Long-form bani for settled recitation.',
  }),
  createNitnemOption({
    id: 'asa-di-var',
    baseBaniId: 'asa-di-var',
    name: 'Asa Di Var',
    baniDbId: 90,
    variant: 'standard',
    detail: 'Morning var for extended reading.',
  }),
  createNitnemOption({
    id: 'aarti',
    baseBaniId: 'aarti',
    name: 'Aarti',
    baniDbId: 22,
    variant: 'adjustable',
    detail: 'Length options appear inside the reader.',
  }),
  createNitnemOption({
    id: 'laavan',
    baseBaniId: 'laavan',
    name: 'Laavan',
    baniDbId: 11,
    variant: 'standard',
    detail: 'Wedding hymns for ceremonial reading.',
  }),
  createNitnemOption({
    id: 'kirtan-sohila',
    baseBaniId: 'kirtan-sohila',
    name: 'Kirtan Sohila',
    baniDbId: 23,
    variant: 'adjustable',
    detail: 'Length options appear inside the reader.',
  }),
]

// Extend the chooser from the same exact readings as Read. Provider identity is
// the deduplication key: labels and overlapping Ang ranges are not interchangeable.
// Preserve the original route IDs (including the older Dheenan Ki spelling), so
// saved routines, reading places and completed versions keep their identities.
const coreProviderIds = new Set(CORE_NITNEM_ROUTE_OPTIONS.map(option => option.baniDbId))
const additionalCatalogOptions: NitnemRouteOption[] = READ_EXACT_BANIS.flatMap(bani => {
  if (!bani.baniDbId || bani.type === 'browse-only' || coreProviderIds.has(bani.baniDbId)
    || (bani.source !== 'G' && bani.source !== 'D')) return []
  const scriptTitle = BANI_SCRIPT_NAMES[bani.baniDbId]?.gurmukhi
  if (!scriptTitle) return []
  const category = getNitnemCategory(bani)
  return [{
    id: bani.id,
    baseBaniId: bani.variantOf ?? bani.id,
    name: bani.name,
    gurmukhiTitle: scriptTitle,
    romanizedTitle: bani.name,
    source: bani.source,
    startAng: bani.startAng,
    endAng: bani.endAng,
    group: 'Additional',
    baniDbId: bani.baniDbId,
    variant: bani.variantOf ? 'exact-variant' : 'standard',
    variantLabel: bani.variantLabel,
    supportsLengthAdjustment: false,
    detail: NITNEM_CATEGORY_LABELS[category],
    category,
    searchTerms: getNitnemSearchTerms(bani),
  }]
})

export const NITNEM_ROUTE_OPTIONS: NitnemRouteOption[] = [
  ...CORE_NITNEM_ROUTE_OPTIONS,
  {
    id: 'ardaas', baseBaniId: 'ardaas', name: 'Ardaas', romanizedTitle: 'Ardaas',
    gurmukhiTitle: BANI_SCRIPT_NAMES[24]!.gurmukhi,
    // G/1 is only the reader's fallback route context. Ardaas is fetched in full
    // by provider ID 24; these values do not assert a scripture attribution/range.
    source: 'G', startAng: 1, endAng: 1, baniDbId: 24,
    group: 'Additional', variant: 'standard', supportsLengthAdjustment: false,
    category: 'short', detail: 'The Sikh prayer.', searchTerms: `Ardas Ardaas ${BANI_SCRIPT_NAMES[24]!.hindi}`,
  },
  ...additionalCatalogOptions,
]

export const NITNEM_ROUTE_ORDER: Record<NitnemRouteOption['id'], number> = NITNEM_ROUTE_OPTIONS.reduce(
  (order, option, index) => {
    order[option.id] = index
    return order
  },
  {} as Record<NitnemRouteOption['id'], number>
)

export function compareNitnemOptions(left: NitnemRouteOption, right: NitnemRouteOption): number {
  return NITNEM_GROUP_ORDER[left.group] - NITNEM_GROUP_ORDER[right.group]
    || NITNEM_ROUTE_ORDER[left.id] - NITNEM_ROUTE_ORDER[right.id]
    || left.name.localeCompare(right.name)
}

export const DEFAULT_NITNEM_OPTION_IDS = [
  'japji-sahib',
  'jaap-sahib',
  'tav-prasad-savaiye',
  'chaupai-sahib',
  'anand-sahib',
  'rehras-sahib',
  'kirtan-sohila',
] as const

export const NITNEM_BANIS: NitnemRouteOption[] = DEFAULT_NITNEM_OPTION_IDS.map(id => {
  const option = NITNEM_ROUTE_OPTIONS.find(entry => entry.id === id)
  if (!option) {
    throw new Error(`Missing default Nitnem route option for ${id}`)
  }
  return option
})

interface NitemState {
  completedDate: string
  completedIds: string[]
  selectedIds: string[]
  completionTrackingEnabled: boolean
  weeklyDayGoal: number
  setWeeklyDayGoal: (goal: number) => void
  setSelectedIds: (ids: string[]) => void
  markComplete: (id: string, readingPath?: string) => void
  unmarkComplete: (id: string, readingPath?: string) => void
  isComplete: (id: string) => boolean
  setCompletionTrackingEnabled: (enabled: boolean) => void
  toggleSelected: (id: string) => void
  moveSelected: (id: string, direction: 'up' | 'down') => void
  isSelected: (id: string) => boolean
  resetSelections: () => void
  resetIfNewDay: () => void
}

function nextCompletionTimestamp(id: string, date: string): string {
  const latest = useNitnemHistoryStore.getState().events
    .filter(event => event.optionId === id && event.date === date)
    .reduce((value, event) => Math.max(value, Date.parse(event.occurredAt)), 0)
  return new Date(Math.max(Date.now(), latest + 1)).toISOString()
}

function todayStr() {
  return toLocalDayStamp(new Date())
}

export function getNitnemOption(optionId: string): NitnemRouteOption | null {
  return NITNEM_ROUTE_OPTIONS.find(option => option.id === optionId) ?? null
}

export function buildNitnemStudyPath(option: NitnemRouteOption): string {
  const sgLength = resolveStudyRouteSgLength({
    baniId: option.baseBaniId,
    baniDbId: option.baniDbId,
  })
  const params = buildStudyRouteSearchParams({
    source: option.source,
    startAng: option.startAng,
    endAng: option.endAng,
    bani: option.name,
    baniDbId: option.baniDbId,
    baniId: option.baseBaniId,
    sgLength,
  })

  return `/study?${params.toString()}`
}

/** Recognize a full selected bani even when this reading is not its usual length. */
export function getNitnemReadingProvenance(option: NitnemRouteOption, readingPath: string): { readingPath: string; readingKey: string } | null {
  const actualKey = getExactReadingKey(readingPath)
  if (!actualKey) return null
  const actual = new URLSearchParams(readingPath.split('?')[1] ?? '')
  if (actual.has('shabadId') || actual.has('hukamnamaDate') || actual.get('flow') === 'ardaas-hukamnama') return null
  const canonical = new URLSearchParams(buildNitnemStudyPath(option).split('?')[1])
  const length = actual.get('sgLength')
  if (option.supportsLengthAdjustment) {
    if (!length || !['short', 'medium', 'long', 'extralong'].includes(length)) return null
    canonical.set('sgLength', length)
  } else if (length !== null) return null
  const canonicalPath = `/study?${canonical}`
  const readingKey = getExactReadingKey(canonicalPath)
  return readingKey && readingKey === actualKey ? { readingPath: canonicalPath, readingKey } : null
}

const LEGACY_NITNEM_ID_MAP: Record<string, string> = {
  'rehras-sahib-focused': 'rehras-sahib',
  'chaupai-sahib-focused': 'chaupai-sahib',
}

export function normalizePersistedNitnemIds(
  ids: unknown,
  fallbackToDefault: boolean = true
): string[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    return fallbackToDefault ? [...DEFAULT_NITNEM_OPTION_IDS] : []
  }

  const normalized = ids
    .filter((id): id is string => typeof id === 'string')
    .map(id => LEGACY_NITNEM_ID_MAP[id] ?? id)
    .filter(id => Boolean(getNitnemOption(id)))

  return normalized.length > 0
    ? Array.from(new Set(normalized))
    : (fallbackToDefault ? [...DEFAULT_NITNEM_OPTION_IDS] : [])
}

export const useNitemStore = create<NitemState>()(
  persist(
    (set, get) => ({
      completedDate: todayStr(),
      completedIds: [],
      selectedIds: [...DEFAULT_NITNEM_OPTION_IDS],
      completionTrackingEnabled: true,
      weeklyDayGoal: 7,
      setWeeklyDayGoal: goal => set({ weeklyDayGoal: normalizeWeeklyDayGoal(goal) }),
      setSelectedIds: ids => {
        const selectedIds = normalizePersistedNitnemIds(ids, false)
        if (selectedIds.length) set({ selectedIds })
      },

      markComplete: (id, readingPath) => {
        const today = todayStr()
        const state = get()
        const option = getNitnemOption(id)
        if (!option || !state.selectedIds.includes(id)) return
        const provenance = getNitnemReadingProvenance(option, readingPath ?? buildNitnemStudyPath(option))
        if (!provenance) return
        useNitnemHistoryStore.getState().importLegacy(state.completedDate, normalizePersistedNitnemIds(state.completedIds, false))
        const base = state.completedDate === today ? normalizePersistedNitnemIds(state.completedIds, false) : []
        if (base.includes(id)) return
        const occurredAt = nextCompletionTimestamp(id, today)
        const event = queueActivityEvent('nitnem.completed', { id, completedDate: today, ...provenance }, occurredAt)
        useNitnemHistoryStore.getState().record({
          id: event.id, optionId: id, date: today, completed: true,
          occurredAt, source: 'manual', wasSelected: true,
          ...provenance,
        })
        set({ completedDate: today, completedIds: [...base, id] })
      },

      unmarkComplete: (id, readingPath) => {
        const today = todayStr()
        const state = get()
        if (!getNitnemOption(id)) return
        useNitnemHistoryStore.getState().importLegacy(state.completedDate, normalizePersistedNitnemIds(state.completedIds, false))
        const base = state.completedDate === today ? normalizePersistedNitnemIds(state.completedIds, false) : []
        if (!base.includes(id)) return
        const previousCompletion = getNitnemCompletionForDay(useNitnemHistoryStore.getState().events, today, id)
        if (readingPath && previousCompletion?.readingKey && getExactReadingKey(readingPath) !== previousCompletion.readingKey) return
        const provenance = previousCompletion ? {
          ...(previousCompletion.readingPath ? { readingPath: previousCompletion.readingPath, readingKey: previousCompletion.readingKey } : {}),
          undoesEventId: previousCompletion.id,
        } : {}
        const occurredAt = nextCompletionTimestamp(id, today)
        const event = queueActivityEvent('nitnem.uncompleted', { id, completedDate: today, ...provenance }, occurredAt)
        useNitnemHistoryStore.getState().record({
          id: event.id, optionId: id, date: today, completed: false,
          occurredAt, source: 'manual', wasSelected: true,
          ...provenance,
        })
        set({ completedDate: today, completedIds: base.filter(value => value !== id) })
      },

      isComplete: (id) => {
        const s = get()
        return s.completedDate === todayStr() && s.completedIds.includes(id)
      },

      setCompletionTrackingEnabled: (enabled) => {
        set({ completionTrackingEnabled: enabled })
      },

      toggleSelected: (id) => {
        const option = getNitnemOption(id)
        if (!option) return

        const state = get()
        const exists = state.selectedIds.includes(id)

        if (exists) {
          if (state.selectedIds.length === 1) return
          set({
            selectedIds: state.selectedIds.filter(entryId => entryId !== id),
          })
          return
        }

        const nextIds = [...state.selectedIds, id]

        set({ selectedIds: nextIds })
      },

      moveSelected: (id, direction) => {
        const state = get()
        const currentIndex = state.selectedIds.indexOf(id)
        if (currentIndex === -1) return

        const nextIndex = direction === 'up' ? currentIndex - 1 : currentIndex + 1
        if (nextIndex < 0 || nextIndex >= state.selectedIds.length) return

        const nextIds = [...state.selectedIds]
        const [movedId] = nextIds.splice(currentIndex, 1)
        nextIds.splice(nextIndex, 0, movedId)
        set({ selectedIds: nextIds })
      },

      isSelected: (id) => {
        return get().selectedIds.includes(id)
      },

      resetSelections: () => {
        set({ selectedIds: [...DEFAULT_NITNEM_OPTION_IDS] })
      },

      resetIfNewDay: () => {
        // Opening Home is a read operation. Recovery freezes must keep saved
        // bytes intact without letting this housekeeping effect crash the app.
        if (hasPersonalStorageRecovery()) return
        const s = get()
        const history = useNitnemHistoryStore.getState()
        try {
          history.importLegacy(s.completedDate, normalizePersistedNitnemIds(s.completedIds, false))
          if (s.completedDate !== todayStr()) {
            set({ completedDate: todayStr(), completedIds: getNitnemCompletedIds(useNitnemHistoryStore.getState().events, todayStr()) })
          }
        } catch {
          // Persist mutates memory before writing. Retain yesterday's state if
          // storage fails; Home already filters completions by the current day.
          withoutPersonalStorageWrites(() => {
            set({ completedDate: s.completedDate, completedIds: s.completedIds })
            useNitnemHistoryStore.setState({ events: history.events })
          })
        }
      },
    }),
    {
      name: 'sikh-nitnem', storage: createJSONStorage(getActivePersonalStorage),
      version: 5,
      migrate: (persisted) => {
        const state = (persisted ?? {}) as Partial<NitemState>
        return {
          completedDate: state.completedDate ?? todayStr(),
          completedIds: normalizePersistedNitnemIds(state.completedIds, false),
          selectedIds: normalizePersistedNitnemIds(state.selectedIds),
          completionTrackingEnabled: true,
          weeklyDayGoal: normalizeWeeklyDayGoal(state.weeklyDayGoal),
        }
      },
      merge: (persisted, current) => {
        const state = (persisted ?? {}) as Partial<NitemState>
        const completedDate = typeof state.completedDate === 'string' ? state.completedDate : todayStr()
        const completedIds = normalizePersistedNitnemIds(state.completedIds, false)
        useNitnemHistoryStore.getState().importLegacy(completedDate, completedIds)
        return {
          ...current,
          completedDate,
          completedIds: getNitnemCompletedIds(useNitnemHistoryStore.getState().events, completedDate),
          selectedIds: normalizePersistedNitnemIds(state.selectedIds),
          completionTrackingEnabled: state.completionTrackingEnabled ?? true,
          weeklyDayGoal: normalizeWeeklyDayGoal(state.weeklyDayGoal),
        }
      },
    }
  )
)

export type NitnemCompletionResult = 'changed' | 'unchanged' | 'unavailable' | 'failed'

function isStorageQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('name' in error)) return false
  return error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED'
}

/** Keep an explicit completion honest if any of its three local writes fails. */
export function setNitnemCompletionSafely(id: string, completed: boolean, readingPath?: string): NitnemCompletionResult {
  const routine = useNitemStore.getState()
  const option = getNitnemOption(id)
  if (!routine.completionTrackingEnabled || !routine.selectedIds.includes(id) || !option) return 'unavailable'
  if (readingPath && !getNitnemReadingProvenance(option, readingPath)) return 'unavailable'
  const previous = getNitnemCompletionForDay(useNitnemHistoryStore.getState().events, todayStr(), id)
  if (!completed && readingPath && previous?.readingKey && getExactReadingKey(readingPath) !== previous.readingKey) return 'unavailable'
  if (routine.isComplete(id) === completed) return 'unchanged'
  const history = useNitnemHistoryStore.getState()
  const activity = useActivityEventsStore.getState()
  const keys = ['sikh-nitnem', 'naamras-nitnem-history', 'naamras-cloud-activity-events']
  let persisted: (string | null)[]
  try {
    persisted = keys.map(key => getPersonalStorage().getItem(key))
  } catch {
    return 'failed'
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if (completed) routine.markComplete(id, readingPath)
      else routine.unmarkComplete(id, readingPath)
      return 'changed'
    } catch (error) {
      // Zustand persistence updates memory before writing. Restore both sides; a
      // storage exception must not leave an apparently successful completion.
      const rollbacks = [
        () => useNitemStore.setState({ completedDate: routine.completedDate, completedIds: routine.completedIds }),
        () => useNitnemHistoryStore.setState({ events: history.events }),
        () => useActivityEventsStore.setState({ pendingEvents: activity.pendingEvents }),
      ]
      for (const rollback of rollbacks) {
        try { rollback() } catch { /* The memory update still precedes a failed write. */ }
      }
      keys.forEach((key, index) => {
        try {
          if (persisted[index] === null) getPersonalStorage().removeItem(key)
          else getPersonalStorage().setItem(key, persisted[index]!)
        } catch { /* Keep the UI retryable when device storage remains unavailable. */ }
      })
      // Both Home and Reader use this transaction. Roll back the partial event
      // first, then retry once after reclaiming only replaceable downloaded data.
      if (attempt === 0 && isStorageQuotaError(error) && releaseRebuildableScriptureCache()) continue
      return 'failed'
    }
  }
  return 'failed'
}

registerPersonalStore(useNitemStore)
